import { describe, expect, it, vi } from "vitest";

import { WEB_ANALYTICS_SCRIPT } from "@meetploy/shared";

import {
	findInjectionPoint,
	prepareWebAnalyticsRequest,
	handleWebAnalyticsRequest,
	injectWebAnalytics,
	type WebAnalyticsConfig,
} from "./web-analytics.js";

const SITE = `wa_${"b".repeat(32)}`;
const ORIGIN = "https://shop.example.test";
const TAG = `<script defer src="/_ploy/insights/script.js" data-ploy-site="${SITE}"></script>`;
const config: WebAnalyticsConfig = { siteToken: SITE, autoInject: true };

function chunked(text: string, size: number): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);
	let offset = 0;
	return new ReadableStream({
		pull(controller) {
			if (offset >= bytes.length) {
				controller.close();
				return;
			}
			controller.enqueue(bytes.slice(offset, offset + size));
			offset += size;
		},
	});
}

async function inject(
	body: BodyInit | null,
	options: {
		headers?: Record<string, string>;
		request?: RequestInit & { headers?: Record<string, string> };
		status?: number;
		pathname?: string;
		trustedInternal?: boolean;
		config?: WebAnalyticsConfig;
	} = {},
) {
	// A browser page navigation unless the test says otherwise.
	const request = new Request(`${ORIGIN}${options.pathname ?? "/"}`, {
		...options.request,
		headers: {
			"Sec-Fetch-Dest": "document",
			...options.request?.headers,
		},
	});
	const prepared = prepareWebAnalyticsRequest(request, {
		config: options.config ?? config,
		pathname: options.pathname ?? "/",
		trustedInternal: options.trustedInternal ?? false,
	});
	const response = await injectWebAnalytics(
		request,
		new Response(body, {
			status: options.status ?? 200,
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				...options.headers,
			},
		}),
		{
			config: options.config ?? config,
			prepared,
			publicOrigin: ORIGIN,
		},
	);
	return { request, response, text: await response.text() };
}

describe("injectWebAnalytics", () => {
	const page = `<!doctype html><html><head><title>Shop</title></head><body>Hi</body></html>`;

	it("adds the tag before </head> exactly once", async () => {
		const { text, response } = await inject(page, {
			headers: { "Content-Length": String(page.length), ETag: '"v1"' },
		});
		expect(text).toBe(page.replace("</head>", `${TAG}</head>`));
		expect(response.headers.get("Content-Length")).toBeNull();
		expect(response.headers.get("ETag")).toBe(
			`W/"v1-ploy-wa-${SITE.slice(3, 15)}s"`,
		);
	});

	it("revalidates injected pages against the origin and current token", async () => {
		const key = SITE.slice(3, 15);
		const { request, response } = await inject(null, {
			status: 304,
			headers: {
				ETag: '"v1"',
				"Last-Modified": "Mon, 01 Jan 2024 00:00:00 GMT",
			},
			request: {
				headers: {
					"If-None-Match": `"raw", W/"v1-ploy-wa-${key}s", W/"v0-ploy-wa-${"z".repeat(12)}s", W/"w2-ploy-wa-${key}w"`,
					"If-Modified-Since": "Mon, 01 Jan 2024 00:00:00 GMT",
				},
			},
		});
		expect(request.headers.get("If-None-Match")).toBe('"v1", W/"w2"');
		expect(request.headers.get("If-Modified-Since")).toBeNull();
		expect(response.status).toBe(304);
		expect(response.headers.get("ETag")).toBe(`W/"v1-ploy-wa-${key}s"`);
		expect(response.headers.get("Last-Modified")).toBeNull();
	});

	it("forces a full page when the cache predates the current token", async () => {
		const { request } = await inject(page, {
			request: {
				headers: {
					"If-None-Match": `"v1", W/"v1-ploy-wa-${"z".repeat(12)}s"`,
				},
			},
		});
		expect(request.headers.get("If-None-Match")).toBeNull();
	});

	it.each<[string, Record<string, string>, boolean]>([
		["a browser navigation", { "Sec-Fetch-Dest": "document" }, true],
		["an iframe", { "Sec-Fetch-Dest": "iframe" }, true],
		["a metadata-less HTML client", { Accept: "text/html,*/*;q=0.8" }, true],
		[
			"a browser fetch()",
			{ "Sec-Fetch-Dest": "empty", Accept: "text/html" },
			false,
		],
		["a JSON API client", { Accept: "application/json" }, false],
		["HTML at q=0", { Accept: "text/html;q=0, application/json" }, false],
		["a wildcard-only client", { Accept: "*/*" }, false],
		["a client without Accept", {}, false],
	])("prepares %s: %s", (_name, headers, expected) => {
		const request = new Request(`${ORIGIN}/api/items`, {
			headers: {
				...headers,
				"If-None-Match": '"json-v1"',
				"If-Modified-Since": "Mon, 01 Jan 2024 00:00:00 GMT",
			},
		});
		expect(
			prepareWebAnalyticsRequest(request, {
				config,
				pathname: "/api/items",
				trustedInternal: false,
			}),
		).toBe(expected);
		if (!expected) {
			expect(request.headers.get("If-None-Match")).toBe('"json-v1"');
			expect(request.headers.get("If-Modified-Since")).not.toBeNull();
		}
	});

	it("leaves validators alone while auto-injection is off", async () => {
		const { request } = await inject(page, {
			config: { siteToken: SITE, autoInject: false },
			request: { headers: { "If-None-Match": '"v1"' } },
		});
		expect(request.headers.get("If-None-Match")).toBe('"v1"');
	});

	it.each([
		[
			"a header",
			"text/html; charset=iso-2022-jp",
			"<head></head><body>OK</body>",
		],
		[
			"a meta tag",
			"text/html",
			'<head><meta charset="iso-2022-jp"><title>\u001b$B</title></head>!\u001b(B</title></head><body>OK</body>',
		],
		[
			"an http-equiv tag",
			"text/html",
			'<head><meta http-equiv="Content-Type" content="text/html; charset=shift_jis"></head>',
		],
		["an unknown label", "text/html; charset=x-made-up", "<head></head>"],
		[
			"an undeclared escape sequence",
			"text/html",
			"<head><title>\u001b$B</title></head>!\u001b(B</title></head>",
		],
	])(
		"serves stateful or unknown encodings from %s untouched",
		async (_name, type, html) => {
			const { text } = await inject(chunked(html, 7), {
				headers: { "Content-Type": type },
			});
			expect(text).toBe(html);
		},
	);

	it("injects for ASCII-compatible encodings", async () => {
		const html = '<head><meta charset="windows-1252"></head>';
		const { text } = await inject(html, {
			headers: { "Content-Type": "text/html; charset=ISO-8859-1" },
		});
		expect(text).toContain(`${TAG}</head>`);
	});

	it("handles streamed documents split inside tags", async () => {
		for (const size of [1, 3, 7, 64]) {
			const { text } = await inject(chunked(page, size));
			expect(text).toBe(page.replace("</head>", `${TAG}</head>`));
		}
	});

	it("injects before <body> when </head> is omitted", async () => {
		const { text } = await inject("<html><title>x</title><body>a</body>");
		expect(text).toBe(`<html><title>x</title>${TAG}<body>a</body>`);
	});

	it("ignores </head> inside scripts, styles, comments and templates", async () => {
		const html = `<head><!-- </head> --><script>const s = "</head></scripture>";</script ><style>/*</head>*/</style><script src="/a.js"/>"</head>"</script><template></head></template></head><body></body>`;
		const { text } = await inject(chunked(html, 5));
		const at = html.lastIndexOf("</head><body>");
		expect(text).toBe(`${html.slice(0, at)}${TAG}${html.slice(at)}`);
	});

	it("decodes gzip bodies for the handler compressor to re-encode", async () => {
		const compressed = new Response(page).body!.pipeThrough(
			new CompressionStream("gzip"),
		);
		const { text, response } = await inject(compressed, {
			headers: { "Content-Encoding": "gzip" },
		});
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(text).toBe(page.replace("</head>", `${TAG}</head>`));
	});

	it("treats an already-decoded body with an encoding header as text", async () => {
		const { text, response } = await inject(page, {
			headers: { "Content-Encoding": "gzip" },
		});
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(text).toContain(TAG);
	});

	it("leaves undecodable encodings untouched", async () => {
		const bytes = new Uint8Array([0x0b, 0x02, 0x80, 0x3c, 0x68]);
		const response = await injectWebAnalytics(
			new Request(ORIGIN),
			new Response(bytes, {
				headers: { "Content-Type": "text/html", "Content-Encoding": "br" },
			}),
			{ config, prepared: true, publicOrigin: ORIGIN },
		);
		expect(response.headers.get("Content-Encoding")).toBe("br");
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
	});

	it.each([
		["a strict nonce policy", "script-src 'nonce-r4nd0m' 'strict-dynamic'"],
		[
			"a policy without connect-src self",
			"default-src 'self'; connect-src https://api.example.test",
		],
		["script-src none", "script-src 'none'"],
	])("never changes or bypasses %s", async (_name, policy) => {
		const { text, response } = await inject(page, {
			headers: { "Content-Security-Policy": policy },
		});
		expect(text).toBe(page);
		expect(response.headers.get("Content-Security-Policy")).toBe(policy);
	});

	it("injects under a policy that allows same-origin scripts", async () => {
		const { text } = await inject(page, {
			headers: { "Content-Security-Policy": "default-src 'self'" },
		});
		expect(text).toContain(TAG);
		expect(text).not.toContain("nonce");
	});

	it("respects a meta Content-Security-Policy in the head", async () => {
		const html = `<head><meta http-equiv="Content-Security-Policy" content="script-src &#39;nonce-x&#39;"></head><body></body>`;
		const { text } = await inject(chunked(html, 9));
		expect(text).toBe(html);
	});

	it("does not duplicate a manual snippet", async () => {
		const html = `<head>${TAG.replace(" defer", ' nonce="n" defer')}</head>`;
		const { text } = await inject(html);
		expect(text).toBe(html);
		const commented = `<head><!-- /_ploy/insights/script.js --></head>`;
		expect((await inject(commented)).text).toContain(TAG);
	});

	it("passes large heads through without scanning beyond 64 KiB", async () => {
		const html = `<head><title>${"x".repeat(70_000)}</title></head><body></body>`;
		const single = await inject(html);
		expect(single.text).toBe(html);
		const streamed = await inject(chunked(html, 4096));
		expect(streamed.text).toBe(html);
	});

	it.each<[string, NonNullable<Parameters<typeof inject>[1]>]>([
		["non-HTML", { headers: { "Content-Type": "application/json" } }],
		["HEAD", { request: { method: "HEAD" } }],
		["errors", { status: 404 }],
		["platform paths", { pathname: "/_ploy/auth/session" }],
		["service bindings", { trustedInternal: true }],
		[
			"fetch() of fragments",
			{ request: { headers: { "Sec-Fetch-Dest": "empty" } } },
		],
		["no-transform", { headers: { "Cache-Control": "no-transform" } }],
		["attachments", { headers: { "Content-Disposition": "attachment" } }],
		["auto-injection off", { config: { siteToken: SITE, autoInject: false } }],
	])("skips %s", async (_name, options) => {
		const { text } = await inject(
			options.request?.method === "HEAD" ? null : page,
			options,
		);
		expect(text).not.toContain("_ploy/insights");
	});

	it("bounds work for documents streamed in tiny chunks", async () => {
		const html = `<head>${'<meta name="x" content="y">'.repeat(600)}</head><body></body>`;
		const started = performance.now();
		const { text } = await inject(chunked(html, 1));
		expect(performance.now() - started).toBeLessThan(5000);
		expect(text).toBe(html);
		const coalesced = await inject(chunked(html, 2048));
		expect(coalesced.text).toContain(`${TAG}</head>`);
	});

	it("leaves scripts in escaped tokenizer states untouched", async () => {
		const html =
			'<html><head><script><!--\nconst embedded = "<script></script></head>";\nwindow.ok = 1;\n//--></script></head><body>OK</body></html>';
		for (const size of [1, 13, html.length]) {
			expect((await inject(chunked(html, size))).text).toBe(html);
		}
		const plainComment = `<head><!-- a --><script>const a = "x";</script></head>`;
		expect((await inject(plainComment)).text).toContain(`${TAG}</head>`);
	});

	it("never injects into plaintext content", async () => {
		const html = "<html><plaintext></head><body>";
		expect((await inject(html)).text).toBe(html);
	});

	it("passes through a document that ends inside its head", async () => {
		const { text } = await inject(chunked("<head></head", 1));
		expect(text).toBe("<head></head");
	});

	it("reports when more bytes are needed", () => {
		const encoder = new TextEncoder();
		expect(findInjectionPoint(encoder.encode("<head><scr"), ORIGIN)).toEqual({
			action: "more",
		});
	});
});

function eventRequest(
	body: string,
	headers: Record<string, string> = {},
): Request {
	return new Request(`${ORIGIN}/_ploy/insights/event`, {
		method: "POST",
		body,
		headers: {
			Origin: ORIGIN,
			"Sec-Fetch-Site": "same-origin",
			"User-Agent": "Mozilla/5.0 Chrome/130",
			"X-Forwarded-For": "203.0.113.99",
			...headers,
		},
	});
}

const beacon = JSON.stringify({
	v: 1,
	site: SITE,
	id: "00000000-0000-4000-8000-000000000001",
	path: "/",
	nav: "load",
	projectId: "someone-else",
});

function context(internalStatus = 200) {
	const internal = {
		fetch: vi.fn(async () => new Response("{}", { status: internalStatus })),
	};
	return {
		internal,
		value: {
			config,
			trustedInternal: false,
			publicOrigin: ORIGIN,
			host: "Shop.Example.Test",
			clientIp: "198.51.100.7" as string | undefined,
			projectId: "project-1",
			deploymentId: "deployment-1",
			internal,
		},
	};
}

describe("handleWebAnalyticsRequest", () => {
	it("serves the tracker only while enabled", async () => {
		const enabled = await handleWebAnalyticsRequest(
			new Request(`${ORIGIN}/_ploy/insights/script.js`),
			"/_ploy/insights/script.js",
			context().value,
		);
		expect(await enabled.text()).toBe(WEB_ANALYTICS_SCRIPT);
		expect(enabled.headers.get("Content-Type")).toContain("javascript");
		const disabled = await handleWebAnalyticsRequest(
			new Request(`${ORIGIN}/_ploy/insights/script.js`),
			"/_ploy/insights/script.js",
			{ ...context().value, config: undefined },
		);
		expect(disabled.status).toBe(404);
	});

	it("forwards the handler's own scope, client IP and user agent", async () => {
		const { internal, value } = context();
		const response = await handleWebAnalyticsRequest(
			eventRequest(beacon),
			"/_ploy/insights/event",
			value,
		);
		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		const [url, init] = internal.fetch.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe("http://internal/web-analytics/events");
		expect(JSON.parse(init.body as string)).toMatchObject({
			projectId: "project-1",
			deploymentId: "deployment-1",
			host: "shop.example.test",
			clientIp: "198.51.100.7",
			userAgent: "Mozilla/5.0 Chrome/130",
		});
	});

	it.each([
		["cross-origin", eventRequest(beacon, { Origin: "https://evil.example" })],
		[
			"cross-site fetch",
			eventRequest(beacon, { "Sec-Fetch-Site": "cross-site" }),
		],
		[
			"another site's token",
			eventRequest(beacon.replace(SITE, `wa_${"c".repeat(32)}`)),
		],
	])("refuses %s beacons", async (_name, request) => {
		const { internal, value } = context();
		const response = await handleWebAnalyticsRequest(
			request,
			"/_ploy/insights/event",
			value,
		);
		expect(response.status).toBe(403);
		expect(internal.fetch).not.toHaveBeenCalled();
	});

	it("refuses service-binding and asset-fetch callers", async () => {
		const { internal, value } = context();
		const response = await handleWebAnalyticsRequest(
			eventRequest(beacon),
			"/_ploy/insights/event",
			{ ...value, trustedInternal: true },
		);
		expect(response.status).toBe(403);
		expect(internal.fetch).not.toHaveBeenCalled();
	});

	it("bounds the body by declared and streamed size", async () => {
		const { internal, value } = context();
		const large = JSON.stringify({ pad: "x".repeat(4096) });
		const declared = await handleWebAnalyticsRequest(
			eventRequest(large),
			"/_ploy/insights/event",
			value,
		);
		expect(declared.status).toBe(413);
		const streamed = new Request(`${ORIGIN}/_ploy/insights/event`, {
			method: "POST",
			body: chunked(large, 512),
			headers: { Origin: ORIGIN },
			duplex: "half",
		} as RequestInit);
		const response = await handleWebAnalyticsRequest(
			streamed,
			"/_ploy/insights/event",
			value,
		);
		expect(response.status).toBe(413);
		expect(internal.fetch).not.toHaveBeenCalled();
	});

	it("drops beacons without a trusted client IP", async () => {
		const { internal, value } = context();
		const response = await handleWebAnalyticsRequest(
			eventRequest(beacon),
			"/_ploy/insights/event",
			{ ...value, clientIp: undefined },
		);
		expect(response.status).toBe(204);
		expect(internal.fetch).not.toHaveBeenCalled();
	});

	it("asks the browser to retry when ingestion is unavailable", async () => {
		const { value } = context(500);
		const response = await handleWebAnalyticsRequest(
			eventRequest(beacon),
			"/_ploy/insights/event",
			value,
		);
		expect(response.status).toBe(503);
	});

	it("rejects other methods and unknown paths", async () => {
		const { value } = context();
		expect(
			(
				await handleWebAnalyticsRequest(
					new Request(`${ORIGIN}/_ploy/insights/event`),
					"/_ploy/insights/event",
					value,
				)
			).status,
		).toBe(405);
		expect(
			(
				await handleWebAnalyticsRequest(
					new Request(`${ORIGIN}/_ploy/insights/other`),
					"/_ploy/insights/other",
					value,
				)
			).status,
		).toBe(404);
	});
});
