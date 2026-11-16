import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import aiWorker from "./ai.js";
import { aiRuntimeCode } from "./serve.js";

import type { Ai } from "@meetploy/types";

const initializeAI = runInNewContext(
	aiRuntimeCode().replace(
		"export function initializeAI",
		"function initializeAI",
	) + "\ninitializeAI",
	{ URL },
) as (
	service: { fetch: (url: string, init: RequestInit) => Promise<Response> },
	baseUrl: string,
	token: string,
) => Ai;
describe("trusted worker AI delegation binding", () => {
	it("issues and revokes via private AI service without exposing the service or replaying calls", async () => {
		const internal = {
			fetch: vi
				.fn()
				.mockResolvedValueOnce(
					Response.json({
						token: "task",
						grantId: "grant",
						expiresAt: Date.now() + 60_000,
					}),
				)
				.mockResolvedValueOnce(Response.json({ revoked: true })),
		};
		const service = {
			fetch: async (url: string, init: RequestInit) =>
				await aiWorker.fetch(new Request(url, init), { internal }),
		};
		const ai = initializeAI(
			service,
			"http://ai/v1",
			"deployment-scoped-project-token",
		);
		expect(Object.keys(ai)).not.toContain("service");
		expect(Object.keys(ai)).not.toContain("token");
		const input = {
			tenantId: "tenant",
			taskId: "task",
			models: ["actual/cheap"],
			ttlSeconds: 60,
			maxRequests: 1,
		};
		expect(await ai.delegate(input)).toMatchObject({
			token: "task",
			grantId: "grant",
		});
		expect(await ai.revoke("grant")).toEqual({ revoked: true });
		expect(internal.fetch).toHaveBeenNthCalledWith(
			1,
			"http://internal/ai/delegate",
			expect.objectContaining({ headers: expect.any(Headers) }),
		);
		const first = internal.fetch.mock.calls[0][1] as RequestInit;
		expect(new Headers(first.headers).get("authorization")).toBe(
			"Bearer deployment-scoped-project-token",
		);
		expect(internal.fetch).toHaveBeenNthCalledWith(
			2,
			"http://internal/ai/delegate/revoke",
			expect.any(Object),
		);
		expect(internal.fetch).toHaveBeenCalledTimes(2);
	});

	it.each([
		[{ prompt: "Hi" }, { messages: [{ role: "user", content: "Hi" }] }],
		[
			{ prompt: "ignored", messages: [{ role: "user", content: "Hi" }] },
			{ messages: [{ role: "user", content: "Hi" }] },
		],
	])("never sends a top-level prompt from AI.run %j", async (inputs, sent) => {
		const fetch = vi.fn((_url: string, _init: RequestInit) =>
			Promise.resolve(Response.json({ ok: true })),
		);
		const ai = initializeAI({ fetch }, "http://ai/v1", "token");
		await ai.run("model", inputs as never);
		const init = fetch.mock.calls[0][1];
		expect(JSON.parse(String(init.body))).toEqual({ model: "model", ...sent });
	});
});
