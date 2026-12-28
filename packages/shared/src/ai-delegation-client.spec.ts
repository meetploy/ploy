import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
	AI_DELEGATION_RUNTIME_CODE,
	createAIDelegationClient,
} from "./ai-delegation-client.js";

for (const [name, factory] of [
	["typed", createAIDelegationClient],
	[
		"generated",
		runInNewContext(
			AI_DELEGATION_RUNTIME_CODE + "\n__ployInitializeAiDelegation",
			{ URL },
		) as typeof createAIDelegationClient,
	],
] as const) {
	describe(`${name} AI delegation client`, () => {
		it.each([
			"https://ploy.test/ai/v1",
			"https://ploy.test/ai/v1/",
			"http://ai/v1",
		])(
			"uses the scoped service and preserves API base paths: %s",
			async (baseUrl) => {
				const fetch = vi.fn().mockResolvedValue(
					Response.json({
						token: "task-token",
						grantId: "grant",
						expiresAt: Date.now() + 60_000,
					}),
				);
				const client = factory({ fetch }, baseUrl, "project-token");
				const input = {
					tenantId: "tenant",
					taskId: "task",
					models: ["actual/cheap"],
					ttlSeconds: 60,
					maxRequests: 1,
				};
				expect(await client.delegate(input)).toMatchObject({
					token: "task-token",
					grantId: "grant",
				});
				const path =
					new URL(baseUrl).hostname === "ai" ? "/delegate" : "/ai/delegate";
				expect(fetch).toHaveBeenCalledWith(new URL(path, baseUrl).toString(), {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer project-token",
					},
					body: JSON.stringify(input),
				});
			},
		);
		it("revokes through the same private service and never retries errors", async () => {
			const fetch = vi
				.fn()
				.mockResolvedValueOnce(Response.json({ revoked: true }))
				.mockResolvedValueOnce(
					Response.json(
						{ message: "sensitive upstream body" },
						{ status: 403 },
					),
				);
			const client = factory({ fetch }, "http://ai/v1", "project-token");
			expect(await client.revoke("grant")).toEqual({ revoked: true });
			expect(fetch).toHaveBeenNthCalledWith(
				1,
				"http://ai/delegate/revoke",
				expect.objectContaining({ body: '{"grantId":"grant"}' }),
			);
			await expect(client.revoke("grant")).rejects.toThrow(
				"AI delegation request failed with status 403",
			);
			expect(fetch).toHaveBeenCalledTimes(2);
		});
		it.each([0, 1, 100, Number.MAX_SAFE_INTEGER])(
			"passes on the final request count %s",
			async (requestCount) => {
				const fetch = vi
					.fn()
					.mockResolvedValue(
						Response.json({ revoked: true, requestCount, projectId: "other" }),
					);
				const client = factory({ fetch }, "http://ai/v1", "project-token");
				const result = await client.revoke("grant");
				expect(result).toEqual({ revoked: true, requestCount });
				expect(Object.keys(result)).toEqual(["revoked", "requestCount"]);
			},
		);
		it.each([
			undefined,
			null,
			-1,
			1.5,
			"3",
			true,
			[1],
			Number.MAX_SAFE_INTEGER + 1,
		])(
			"leaves out the unusable request count %j but keeps the revocation",
			async (requestCount) => {
				const fetch = vi
					.fn()
					.mockResolvedValue(Response.json({ revoked: true, requestCount }));
				const client = factory({ fetch }, "http://ai/v1", "project-token");
				const result = await client.revoke("grant");
				expect(result.revoked).toBe(true);
				expect(Object.keys(result)).toEqual(["revoked"]);
			},
		);
		it("rejects a request count without a confirmed revocation", async () => {
			for (const revoked of [undefined, false, "true"]) {
				const fetch = vi
					.fn()
					.mockResolvedValue(Response.json({ revoked, requestCount: 1 }));
				const client = factory({ fetch }, "http://ai/v1", "project-token");
				await expect(client.revoke("grant")).rejects.toThrow(
					"Invalid AI revocation response",
				);
			}
		});
		it("rejects malformed successful responses rather than returning broad or incomplete capabilities", async () => {
			const fetch = vi
				.fn()
				.mockImplementation(async () =>
					Response.json({ token: "project-only" }),
				);
			const client = factory({ fetch }, "http://ai/v1", "project-token");
			await expect(
				client.delegate({
					tenantId: "tenant",
					taskId: "task",
					models: ["actual/cheap"],
					ttlSeconds: 1,
				}),
			).rejects.toThrow("Invalid AI delegation response");
			await expect(client.revoke("grant")).rejects.toThrow(
				"Invalid AI revocation response",
			);
		});
	});
}

it("serializes a closure-free runtime without bundler helper references", () => {
	expect(AI_DELEGATION_RUNTIME_CODE).not.toContain("__name(");
	expect(AI_DELEGATION_RUNTIME_CODE).not.toContain("__async(");
});
