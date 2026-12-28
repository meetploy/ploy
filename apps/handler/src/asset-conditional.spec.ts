import { describe, expect, it, vi } from "vitest";

import { compressResponse, tryServeDynamicAsset } from "./serve.js";

import type { BuildManifest } from "./load.js";

let sequence = 0;
function store(indexed = true) {
	const fsDir = `sites/test/conditional-${String(sequence++)}/`;
	return {
		fsDir,
		manifest: {
			version: 1,
			assets: indexed ? { index: "ploy-assets.json" } : {},
		} as BuildManifest,
		client: {
			getObject: vi.fn(async () =>
				JSON.stringify({ version: 1, paths: ["/logo.svg", "/404.html"] }),
			),
			getObjectResponse: vi.fn(async (key: string) =>
				key.endsWith("/logo.svg") || key.endsWith("/404.html")
					? new Response("asset")
					: null,
			),
		},
	};
}
function serve(
	s: ReturnType<typeof store>,
	headers: HeadersInit = {},
	method = "GET",
	path = "/logo.svg",
) {
	return tryServeDynamicAsset(
		s.client,
		s.fsDir,
		path,
		new Request(`https://site.example${path}`, { method, headers }),
		s.manifest,
	);
}

describe("static asset validators", () => {
	it("returns a weak opaque validator and revalidates from the v1 index without fetching bytes", async () => {
		const s = store();
		const response = await serve(s);
		const etag = response?.headers.get("ETag");
		expect(etag).toMatch(/^W\/"[a-f0-9]{64}"$/);
		s.client.getObjectResponse.mockClear();
		const conditional = await serve(s, { "If-None-Match": `"other", ${etag}` });
		expect(conditional?.status).toBe(304);
		expect(conditional?.body).toBeNull();
		expect(conditional?.headers.get("ETag")).toBe(etag);
		expect(conditional?.headers.get("Cache-Control")).toBe(
			response?.headers.get("Cache-Control"),
		);
		expect(conditional?.headers.get("Vary")).toBe("Accept-Encoding");
		expect(conditional?.headers.has("Content-Length")).toBe(false);
		expect(s.client.getObjectResponse).not.toHaveBeenCalled();
		expect(s.client.getObject).toHaveBeenCalledTimes(1);
	});
	it("weakly compares strong tags, handles wildcard and HEAD", async () => {
		const s = store();
		const etag = (await serve(s))!.headers.get("ETag")!;
		for (const method of ["GET", "HEAD"]) {
			for (const tag of [etag.slice(2), "*", `W/"comma,inside", ${etag}`]) {
				const response = await serve(s, { "If-None-Match": tag }, method);
				expect(response?.status).toBe(304);
				expect(response?.body).toBeNull();
			}
		}
		const head = await serve(s, {}, "HEAD");
		expect(head?.status).toBe(200);
		expect(head?.body).toBeNull();
		expect(head?.headers.get("ETag")).toBe(etag);
	});
	it("does not validate missing files, non-read methods or 404 fallback bodies", async () => {
		const s = store();
		expect(
			await serve(s, { "If-None-Match": "*" }, "GET", "/missing.svg"),
		).toBeNull();
		expect(await serve(s, { "If-None-Match": "*" }, "POST")).toBeNull();
		s.manifest.assets = {
			index: "ploy-assets.json",
			notFoundHandling: "404-page",
		} as typeof s.manifest.assets;
		const response = await serve(
			s,
			{ "If-None-Match": "*" },
			"GET",
			"/missing",
		);
		expect(response?.status).toBe(404);
	});
	it("keeps old deployments working but checks storage before validating", async () => {
		const s = store(false);
		const etag = (await serve(s))!.headers.get("ETag")!;
		const response = await serve(s, { "If-None-Match": etag });
		expect(response?.status).toBe(304);
		expect(response?.body).toBeNull();
		expect(s.client.getObjectResponse).toHaveBeenCalledTimes(2);
		expect(s.client.getObject).not.toHaveBeenCalled();
	});
	it("changes validators for redeploys and preserves weak validators through compression", async () => {
		const a = store();
		const b = store();
		const response = (await serve(a))!;
		expect((await serve(b))!.headers.get("ETag")).not.toBe(
			response.headers.get("ETag"),
		);
		const gzip = compressResponse(
			new Request("https://site.example/logo.svg", {
				headers: { "Accept-Encoding": "gzip" },
			}),
			response,
		);
		expect(gzip.headers.get("ETag")).toBe(response.headers.get("ETag"));
		expect(gzip.headers.get("Vary")).toBe("Accept-Encoding");
		const conditional = await serve(a, {
			"Accept-Encoding": "identity",
			"If-None-Match": gzip.headers.get("ETag")!,
		});
		expect(conditional?.status).toBe(304);
	});
});
