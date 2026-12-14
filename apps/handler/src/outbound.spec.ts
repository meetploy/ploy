import { readFileSync } from "node:fs";

import { describe, expect, it, type Mock, vi } from "vitest";

import outboundHandler from "./outbound.js";

type FetchFn = (url: string | Request, init?: RequestInit) => Promise<Response>;

const createEnv = (
	internetFetch: Mock<FetchFn>,
	aiFetch: Mock<FetchFn> = vi.fn<FetchFn>(),
) => {
	return {
		internet: { fetch: internetFetch },
		ai: { fetch: aiFetch },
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
