import { afterEach, describe, expect, it, vi } from "vitest";

import { createAiBinding } from "./ai-binding.js";

describe("createAiBinding", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("routes AI.run() through /run and translates prompt inputs", async () => {
		const fetchMock = vi.fn(async (_input, _init?: RequestInit) => {
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const ai = createAiBinding("https://example.com/v1", "test-token");
		await ai.run("test-model", { prompt: "Hello, World" });

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe("https://example.com/run");
		expect(init?.headers).toMatchObject({
			"Content-Type": "application/json",
			Authorization: "Bearer test-token",
		});
		expect(JSON.parse(String(init?.body))).toEqual({
			model: "test-model",
			messages: [{ role: "user", content: "Hello, World" }],
		});
	});

	it("drops prompt when AI.run() also gets messages", async () => {
		const fetchMock = vi.fn(async (_input, _init?: RequestInit) =>
			Response.json({ ok: true }),
		);
		vi.stubGlobal("fetch", fetchMock);

		const ai = createAiBinding("https://example.com/v1", "test-token");
		await ai.run("test-model", {
			prompt: "ignored",
			messages: [{ role: "user", content: "Hi" }],
		});

		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(JSON.parse(String(init?.body))).toEqual({
			model: "test-model",
			messages: [{ role: "user", content: "Hi" }],
		});
	});

	it("preserves the AI base path and sends model names in the JSON body", async () => {
		const fetchMock = vi.fn(async () => {
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const ai = createAiBinding("https://example.com/ai/v1", "test-token");
		await ai.run("@cf/meta/llama-3.1-8b-instruct", { prompt: "Hello" });

		const [url, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe("https://example.com/ai/run");
		expect(JSON.parse(String(init?.body))).toMatchObject({
			model: "@cf/meta/llama-3.1-8b-instruct",
			messages: [{ role: "user", content: "Hello" }],
		});
	});

	it("returns the response body stream for streamed requests", async () => {
		const stream = new ReadableStream();
		const fetchMock = vi.fn(async () => {
			return new Response(stream, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const ai = createAiBinding("https://example.com/v1", "test-token");
		const result = await ai.run("test-model", { messages: [], stream: true });

		expect(result).toBe(stream);
	});

	it("ignores extra Authorization and Content-Type headers", async () => {
		const fetchMock = vi.fn(async () => {
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const ai = createAiBinding("https://example.com/v1", "test-token");
		await ai.run(
			"test-model",
			{ prompt: "Hello" },
			{
				extraHeaders: {
					Authorization: "Bearer wrong-token",
					"Content-Type": "text/plain",
					"X-Test": "ok",
					"X-LLMGateway-UID": "user-1",
				},
			},
		);

		const [, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(init?.headers).toMatchObject({
			Authorization: "Bearer test-token",
			"Content-Type": "application/json",
			"X-Test": "ok",
			// Attribution reaches the Ploy AI proxy, which validates and
			// re-namespaces it the same way for local dev and deployments.
			"X-LLMGateway-UID": "user-1",
		});
	});

	it("rejects unsupported AI.run options instead of silently dropping them", async () => {
		const ai = createAiBinding("https://example.com/v1", "test-token");

		await expect(
			ai.run("test-model", { prompt: "Hello" }, { queueRequest: true }),
		).rejects.toThrow("queueRequest");
		await expect(
			ai.run("test-model", { prompt: "Hello" }, { tags: ["demo"] }),
		).rejects.toThrow("tags");
		await expect(
			ai.run(
				"test-model",
				{ prompt: "Hello" },
				{
					gateway: { id: "gateway-1" },
				},
			),
		).rejects.toThrow("gateway overrides");
	});

	it("preserves status and parsed payload on non-raw errors", async () => {
		const fetchMock = vi.fn(async () => {
			return new Response(
				JSON.stringify({
					error: "Pro plan required",
					message:
						"AI service requires a Pro plan. Please upgrade to use this feature.",
				}),
				{
					status: 403,
					headers: { "Content-Type": "application/json" },
				},
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		const ai = createAiBinding("https://example.com/v1", "test-token");

		await expect(
			ai.run("test-model", { prompt: "Hello" }),
		).rejects.toMatchObject({
			message: "Pro plan required",
			status: 403,
			payload: {
				error: "Pro plan required",
				message:
					"AI service requires a Pro plan. Please upgrade to use this feature.",
			},
		});
	});
});
