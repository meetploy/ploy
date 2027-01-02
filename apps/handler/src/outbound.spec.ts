import { readFileSync } from "node:fs";

import { describe, expect, it, type Mock, vi } from "vitest";

import outboundHandler from "./outbound.js";

type FetchFn = (url: string | Request, init?: RequestInit) => Promise<Response>;

const createEnv = (
	internetFetch: Mock<FetchFn>,
	aiFetch: Mock<FetchFn> = vi.fn<FetchFn>(),
	internalFetch: Mock<FetchFn> = vi.fn<FetchFn>(),
) => {
	return {
		internet: { fetch: internetFetch },
		ai: { fetch: aiFetch },
		internal: { fetch: internalFetch },
	};
};

describe("outbound internet requests", () => {
	it("adds the default Ploy user agent", async () => {
		const internetFetch = vi
			.fn<FetchFn>()
			.mockResolvedValue(new Response(null));

		await outboundHandler.fetch(
			new Request("https://api.github.com/repos/meetploy/ploy"),
			createEnv(internetFetch),
		);

		const forwardedRequest = internetFetch.mock.calls[0]?.[0] as Request;
		expect(forwardedRequest.headers.get("user-agent")).toBe("ploy");
	});

	it("preserves a user-provided user agent", async () => {
		const internetFetch = vi
			.fn<FetchFn>()
			.mockResolvedValue(new Response(null));

		await outboundHandler.fetch(
			new Request("https://api.github.com/repos/meetploy/ploy", {
				headers: { "user-agent": "custom-client/1.0" },
			}),
			createEnv(internetFetch),
		);

		const forwardedRequest = internetFetch.mock.calls[0]?.[0] as Request;
		expect(forwardedRequest.headers.get("user-agent")).toBe(
			"custom-client/1.0",
		);
	});

	it("routes the credential-gated AI URL through its private service", async () => {
		const internetFetch = vi.fn<FetchFn>();
		const aiFetch = vi.fn<FetchFn>().mockResolvedValue(new Response("ok"));
		const request = new Request("http://ai/v1/chat/completions", {
			headers: { Authorization: "Bearer scoped-token" },
		});

		const response = await outboundHandler.fetch(
			request,
			createEnv(internetFetch, aiFetch),
		);

		expect(response.status).toBe(200);
		expect(aiFetch).toHaveBeenCalledWith(request);
		expect(internetFetch).not.toHaveBeenCalled();
	});

	it.each(["db", "broker", "internal", "sandbox", "s3"])(
		"rejects the reserved %s service hostname",
		async (hostname) => {
			const internetFetch = vi.fn<FetchFn>();
			const response = await outboundHandler.fetch(
				new Request(`http://${hostname}/`),
				createEnv(internetFetch),
			);

			expect(response.status).toBe(403);
			expect(internetFetch).not.toHaveBeenCalled();
		},
	);
});

describe("Apple push requests", () => {
	it.each([
		["api.push.apple.com", "production"],
		["api.sandbox.push.apple.com", "sandbox"],
		["API.PUSH.APPLE.COM:443", "production"],
	])("routes https://%s to the %s service route", async (host, route) => {
		const internetFetch = vi.fn<FetchFn>();
		const answer = new Response('{"reason":"TooManyRequests"}', {
			status: 429,
			headers: { "apns-id": "id-1" },
		});
		const internalFetch = vi.fn<FetchFn>().mockResolvedValue(answer);

		const response = await outboundHandler.fetch(
			new Request(`https://${host}/3/device/abc?x=1`, {
				method: "POST",
				headers: {
					authorization: "bearer token",
					"apns-topic": "test.app",
					"x-ploy-push-path": "/forged",
				},
				body: "{}",
			}),
			createEnv(internetFetch, undefined, internalFetch),
		);

		expect(response).toBe(answer);
		expect(internetFetch).not.toHaveBeenCalled();
		const [url, init] = internalFetch.mock.calls[0] ?? [];
		expect(url).toBe(`http://internal/apple-push/${route}`);
		expect(init).toMatchObject({ method: "POST", redirect: "manual" });
		expect(Object.fromEntries(new Headers(init?.headers))).toMatchObject({
			authorization: "bearer token",
			"apns-topic": "test.app",
			"user-agent": "ploy",
			"x-ploy-push-path": "/3/device/abc?x=1",
		});
		expect(await new Response(init?.body).text()).toBe("{}");
	});

	it("answers 502 without details when the internal service is unreachable", async () => {
		const internetFetch = vi.fn<FetchFn>();
		const internalFetch = vi
			.fn<FetchFn>()
			.mockRejectedValue(new Error("connect failed: 10.0.0.1:80"));

		const response = await outboundHandler.fetch(
			new Request("https://api.push.apple.com/3/device/abc"),
			createEnv(internetFetch, undefined, internalFetch),
		);

		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({
			error: "PloyPushConnectionFailed",
		});
		expect(internetFetch).not.toHaveBeenCalled();
	});

	it.each([
		"https://api.push.apple.com.evil.test/3/device/abc",
		"https://evil-api.push.apple.com/3/device/abc",
		"https://push.apple.com/3/device/abc",
		"https://api.push.apple.com./3/device/abc",
		"https://api.push.apple.com:2197/3/device/abc",
		"https://api.push.apple.com:8443/3/device/abc",
		"http://api.push.apple.com/3/device/abc",
		"https://evil.test/https://api.push.apple.com/3/device/abc",
		"https://evil.test/#@api.push.apple.com",
		"https://api.push.apple.com@evil.test/3/device/abc",
	])("leaves %s on the internet path", async (url) => {
		const internetFetch = vi
			.fn<FetchFn>()
			.mockResolvedValue(new Response(null));
		const internalFetch = vi.fn<FetchFn>();
		// Node refuses to build a Request with userinfo; workerd does not.
		const request = Object.defineProperty(
			new Request("https://evil.test/", {
				headers: { "user-agent": "test" },
			}),
			"url",
			{ value: url },
		);

		await outboundHandler.fetch(
			request,
			createEnv(internetFetch, undefined, internalFetch),
		);

		expect(internetFetch).toHaveBeenCalledExactlyOnceWith(request);
		expect(internalFetch).not.toHaveBeenCalled();
	});
});

describe("worker network isolation", () => {
	it("allows the user-worker network to reach only public addresses", () => {
		const config = readFileSync(
			new URL("../workerd.capnp", import.meta.url),
			"utf8",
		);

		expect(config).toMatch(
			/\(name = "internet",\s+network = \(\s+allow = \["public"\]/,
		);
		expect(config).toContain('globalOutbound = "internet"');
	});
});
