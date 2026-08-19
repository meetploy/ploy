import { describe, expect, it, vi } from "vitest";

import outboundHandler from "./outbound.js";

const createEnv = (internetFetch: ReturnType<typeof vi.fn>) => {
	return {
		internet: { fetch: internetFetch },
	};
};

describe("outbound internet requests", () => {
	it("adds the default Ploy user agent", async () => {
		const internetFetch = vi.fn().mockResolvedValue(new Response(null));

		await outboundHandler.fetch(
			new Request("https://api.github.com/repos/meetploy/ploy"),
			createEnv(internetFetch),
		);

		const forwardedRequest = internetFetch.mock.calls[0]?.[0] as Request;
		expect(forwardedRequest.headers.get("user-agent")).toBe("ploy");
	});

	it("preserves a user-provided user agent", async () => {
		const internetFetch = vi.fn().mockResolvedValue(new Response(null));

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

	it.each(["db", "broker", "internal", "sandbox", "ai", "s3"])(
		"rejects the reserved %s service hostname",
		async (hostname) => {
			const internetFetch = vi.fn();
			const response = await outboundHandler.fetch(
				new Request(`http://${hostname}/`),
				createEnv(internetFetch),
			);

			expect(response.status).toBe(403);
			expect(internetFetch).not.toHaveBeenCalled();
		},
	);
});
