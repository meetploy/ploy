import {
	brotliCompressSync,
	deflateRawSync,
	gzipSync,
	zstdCompressSync,
} from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAIToken, createSandboxToken } from "@meetploy/shared";

import { proxyAIRequest } from "../../../packages/tools/src/ai-gateway.js";
import { aiRoutes as internalRoutes } from "../../internal/src/routes/ai/proxy.js";
import { aiRoutes as publicRoutes } from "../src/routes/ai.js";

import type { AIUsageEvent } from "@meetploy/shared";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	deployment: vi.fn(),
	record: vi.fn(),
	fetch: vi.fn(),
	warn: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			project: { findFirst: mocks.project },
			deployment: { findFirst: mocks.deployment },
		},
	},
	ProjectStatus: { DELETED: "deleted" },
	OrganizationStatus: { DELETED: "deleted" },
}));
vi.mock("@meetploy/logger", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	logger: { warn: mocks.warn },
}));
vi.mock("../../../packages/tools/src/ai-usage.js", () => ({
	recordAIUsage: mocks.record,
}));
vi.mock("@meetploy/tools", () => ({ proxyAIRequest }));

const project = {
	id: "project",
	organizationId: "org",
	status: "active",
	ai: true,
	organization: { status: "active", plan: "pro" },
};
const body = JSON.stringify({
	model: "arbitrary/model",
	messages: [{ role: "user", content: "private prompt" }],
});
let token: string;

beforeEach(async () => {
	vi.resetAllMocks();
	vi.stubEnv("NODE_ENV", "test");
	vi.stubEnv("PLOY_AI_TOKEN_SECRET", "test-signing-key-for-ai-gateway-tests");
	vi.stubEnv("LLM_GATEWAY_API_KEY", " upstream-key \n");
	vi.stubEnv("LLM_GATEWAY_BASE_URL", "https://upstream.test");
	vi.stubGlobal("fetch", mocks.fetch);
	mocks.project.mockResolvedValue(project);
	mocks.deployment.mockResolvedValue({ id: "deployment" });
	mocks.record.mockResolvedValue(undefined);
	mocks.fetch.mockImplementation(() =>
		Promise.resolve(
			Response.json({ model: "arbitrary/model", usage: { cost: "0.03" } }),
		),
	);
	token = await createAIToken("project", "deployment");
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

for (const [name, routes] of [
	["public", publicRoutes],
	["internal", internalRoutes],
] as const) {
	describe(`${name} AI gateway`, () => {
		async function request(
			path = "/v1/chat/completions",
			init: RequestInit = {},
		): Promise<Response> {
			return await routes.request(`https://ploy.test/ai${path}`, {
				method: "POST",
				body,
				headers: { authorization: `Bearer ${token}` },
				...init,
			});
		}
		it.each(["", "forged.token"])(
			"rejects missing/forged auth %s",
			async (credential) => {
				const response = await request(undefined, {
					headers: credential ? { authorization: `Bearer ${credential}` } : {},
				});
				expect(response.status).toBe(401);
				expect(mocks.fetch).not.toHaveBeenCalled();
			},
		);
		it("rejects expired and sandbox tokens", async () => {
			for (const credential of [
				await createAIToken("project", undefined, -1),
				await createSandboxToken("org", "project"),
			]) {
				expect(
					(
						await request(undefined, {
							headers: { authorization: `Bearer ${credential}` },
						})
					).status,
				).toBe(401);
			}
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it.each([
			[undefined, 404],
			[{ ...project, status: "deleted" }, 404],
			[{ ...project, organization: { status: "deleted", plan: "pro" } }, 404],
			[{ ...project, ai: false }, 403],
			[{ ...project, organization: { status: "active", plan: "free" } }, 403],
		])("rejects ineligible resources", async (value, status) => {
			mocks.project.mockResolvedValue(value);
			expect((await request()).status).toBe(status);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it("preserves the free-plan error consumed by AI.run clients", async () => {
			mocks.project.mockResolvedValue({
				...project,
				organization: { status: "active", plan: "free" },
			});
			const response = await request();
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({
				error: "Pro plan required",
				message:
					"AI service requires a Pro plan. Please upgrade to use this feature.",
			});
		});
		it("rejects deployment/project mismatches", async () => {
			mocks.deployment.mockResolvedValue(undefined);
			expect((await request()).status).toBe(403);
			expect(mocks.deployment).toHaveBeenCalledWith(
				expect.objectContaining({
					where: { id: "deployment", projectId: "project" },
				}),
			);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it("accepts project-only Anthropic credentials and records trusted billing identity", async () => {
			const response = await request("/v1/messages", {
				headers: { "x-api-key": await createAIToken("project") },
			});
			await response.text();
			expect(response.status).toBe(200);
			expect(mocks.record).toHaveBeenCalledWith(
				expect.objectContaining({
					projectId: "project",
					organizationId: "org",
					deploymentId: undefined,
					cost: "0.03",
				}),
			);
		});
		it.each([
			["/v1/chat/completions", { model: "@prompt/support", messages: [] }],
			["/v1/chat/completions", { model: " @Prompt/support@2", messages: [] }],
			["/v1/chat/completions", { model: "m", prompt: { id: "support" } }],
			["/v1/chat/completions", { prompt: null, messages: [] }],
			["/run", { model: "m", prompt: { id: "support" } }],
			["/v1/messages", { model: "m", prompt: { id: "support" } }],
			[
				"/v1/responses",
				{ model: "m", prompt: { id: "support" }, store: false },
			],
			[
				"/v1/responses",
				{ model: "@prompt/support", input: "hi", store: false },
			],
			["/v1/embeddings", { model: "@prompt/support", input: "hi" }],
			["/v1/images/generations", { model: "@prompt/support", prompt: "cat" }],
		])("rejects stored prompt references on %s", async (path, payload) => {
			const response = await request(path, { body: JSON.stringify(payload) });
			expect(response.status).toBe(400);
			expect(
				((await response.json()) as { message: string }).message,
			).toContain("Stored prompt references");
			expect(mocks.fetch).not.toHaveBeenCalled();
			expect(mocks.record).not.toHaveBeenCalled();
		});
		it("rejects stored prompt models in AI SDK model headers", async () => {
			const response = await request("/v1/ai/language-model", {
				body: JSON.stringify({ prompt: [] }),
				headers: {
					authorization: `Bearer ${token}`,
					"ai-language-model-id": "@prompt/support",
				},
			});
			expect(response.status).toBe(400);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it.each([
			["/v1/images/generations", { model: "image/model", prompt: "a cat" }],
			["/v1/ai/language-model", { prompt: [{ role: "user", content: [] }] }],
			["/v1/embeddings", { model: "embed/model", input: "@prompt/text" }],
		])("keeps the native prompt field on %s", async (path, payload) => {
			const response = await request(path, { body: JSON.stringify(payload) });
			await response.text();
			expect(response.status).toBe(200);
			expect(JSON.parse(mocks.fetch.mock.calls[0][1].body as string)).toEqual(
				payload,
			);
		});
		it("forwards exactly the body it inspected", async () => {
			const response = await request(undefined, {
				body: '{"model":"@prompt/support","model":"allowed/model","messages":[]}',
			});
			await response.text();
			expect(response.status).toBe(200);
			expect(mocks.fetch.mock.calls[0][1].body).toBe(
				'{"model":"allowed/model","messages":[]}',
			);
		});
		it("accepts bodies above the old 16 MiB cap", async () => {
			const payload = {
				model: "m",
				messages: [{ role: "user", content: "a".repeat(20 * 1024 * 1024) }],
			};
			const response = await request(undefined, {
				body: JSON.stringify(payload),
			});
			await response.text();
			expect(response.status).toBe(200);
			expect(mocks.fetch.mock.calls[0][1].body).toBe(JSON.stringify(payload));
		});
		it("rejects bodies over LLM Gateway's 100 MiB limit with 413", async () => {
			const chunk = new Uint8Array(1024 * 1024).fill(0x20);
			let sent = 0;
			const response = await request(undefined, {
				body: new ReadableStream<Uint8Array>({
					pull(controller) {
						if (sent++ > 100) {
							controller.close();
						} else {
							controller.enqueue(chunk);
						}
					},
				}),
				duplex: "half",
			} as RequestInit);
			expect(response.status).toBe(413);
			expect(((await response.json()) as { message: string }).message).toBe(
				"AI request body exceeds 100 MiB",
			);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it.each([
			["gzip", gzipSync],
			["zstd", zstdCompressSync],
			["br", brotliCompressSync],
			["deflate", deflateRawSync],
		] as const)(
			"decodes %s bodies and forwards them uncompressed",
			async (encoding, compress) => {
				const response = await request(undefined, {
					body: new Uint8Array(compress(Buffer.from(body))),
					headers: {
						authorization: `Bearer ${token}`,
						"content-encoding": encoding,
					},
				});
				await response.text();
				expect(response.status).toBe(200);
				const init = mocks.fetch.mock.calls[0][1] as RequestInit;
				expect(JSON.parse(init.body as string)).toEqual(JSON.parse(body));
				expect((init.headers as Headers).has("content-encoding")).toBe(false);
			},
		);
		it("rejects unsupported content encodings with 415", async () => {
			const response = await request(undefined, {
				headers: {
					authorization: `Bearer ${token}`,
					"content-encoding": "compress",
				},
			});
			expect(response.status).toBe(415);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it("rejects non-JSON inference bodies before calling upstream", async () => {
			const response = await request(undefined, { body: "not json" });
			expect(response.status).toBe(400);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it("re-namespaces app attribution and sets Ploy attribution last", async () => {
			const response = await request(undefined, {
				headers: {
					authorization: `Bearer ${token}`,
					"x-llmgateway-uid": "user-1",
					"x-llmgateway-route": "/api/chat",
					"x-llmgateway-ploy-organization": "victim",
					"x-llmgateway-ploy-deployment": "victim",
					"x-llmgateway-app-ploy-project": "victim",
					"x-llmgateway-thinking-type": "enabled",
					"x-llmgateway-tenant-id": "spoof",
					"x-llmgateway-bad": "x".repeat(257),
					"x-source": "victim.example",
					"http-referer": "https://app.example/chat",
					"x-title": "Claude Code",
					"user-agent": "claude-cli/1.0",
				},
			});
			await response.text();
			expect(response.status).toBe(200);
			const headers = mocks.fetch.mock.calls[0][1].headers as Headers;
			const event = mocks.record.mock.calls[0][0] as AIUsageEvent;
			expect(headers.get("x-source")).toBe("meetploy.com");
			expect(headers.get("user-agent")).toBe("ploy-ai-proxy");
			expect(headers.has("http-referer")).toBe(false);
			expect(headers.has("x-title")).toBe(false);
			expect(
				Object.fromEntries(
					[...headers].filter(([name]) => name.startsWith("x-llmgateway-")),
				),
			).toEqual({
				"x-llmgateway-app-referer": "https://app.example/chat",
				"x-llmgateway-app-source": "victim.example",
				"x-llmgateway-app-title": "Claude Code",
				"x-llmgateway-app-route": "/api/chat",
				"x-llmgateway-app-tenant-id": "spoof",
				"x-llmgateway-app-uid": "user-1",
				"x-llmgateway-ploy-deployment": "deployment",
				"x-llmgateway-ploy-organization": "org",
				"x-llmgateway-ploy-project": "project",
				"x-llmgateway-ploy-request-id": event.id,
			});
			expect(event).toMatchObject({
				attribution: {
					referer: "https://app.example/chat",
					source: "victim.example",
					title: "Claude Code",
					route: "/api/chat",
					"tenant-id": "spoof",
					uid: "user-1",
				},
				attributionDropped: 5,
			});
		});
		it("attributes a decoded gzip body and rejects a prompt model alongside it", async () => {
			const response = await request(undefined, {
				body: new Uint8Array(gzipSync(Buffer.from(body))),
				headers: {
					authorization: `Bearer ${token}`,
					"content-encoding": "gzip",
					"x-llmgateway-uid": "user-1",
				},
			});
			await response.text();
			expect(response.status).toBe(200);
			const init = mocks.fetch.mock.calls[0][1] as RequestInit;
			const headers = init.headers as Headers;
			expect(JSON.parse(init.body as string)).toEqual(JSON.parse(body));
			expect(headers.has("content-encoding")).toBe(false);
			expect(headers.get("x-llmgateway-app-uid")).toBe("user-1");
			const rejected = await request(undefined, {
				body: new Uint8Array(
					gzipSync(Buffer.from('{"model":"@prompt/x","messages":[]}')),
				),
				headers: {
					authorization: `Bearer ${token}`,
					"content-encoding": "gzip",
					"x-llmgateway-uid": "user-1",
				},
			});
			expect(rejected.status).toBe(400);
			expect(mocks.fetch).toHaveBeenCalledTimes(1);
		});
		it("omits attribution fields from usage when none were sent", async () => {
			await (await request()).text();
			const event = mocks.record.mock.calls[0][0] as AIUsageEvent;
			expect(event).not.toHaveProperty("attribution");
			expect(event).not.toHaveProperty("attributionDropped");
		});
		it("allows query auth only in development and never forwards the token", async () => {
			vi.stubEnv("NODE_ENV", "production");
			expect(
				(
					await request(` /v1/models?token=${token}`.trim(), {
						headers: {},
						method: "GET",
						body: undefined,
					})
				).status,
			).toBe(401);
			vi.stubEnv("NODE_ENV", "development");
			const response = await request(`/v1/models?token=${token}&format=json`, {
				headers: {},
				method: "GET",
				body: undefined,
			});
			await response.text();
			expect(String(mocks.fetch.mock.calls[0][0])).toBe(
				"https://upstream.test/v1/models?format=json",
			);
		});
		it("strips credential queries even with production header authentication", async () => {
			vi.stubEnv("NODE_ENV", "production");
			await (
				await request("/v1/chat/completions?token=secret&other=yes")
			).text();
			expect(String(mocks.fetch.mock.calls[0][0])).toBe(
				"https://upstream.test/v1/chat/completions?other=yes",
			);
			expect(JSON.stringify(mocks.record.mock.calls)).not.toContain("secret");
		});
		it.each([
			"/run",
			"/v1/chat/completions",
			"/v1/messages",
			"/v1/embeddings",
			"/v1/images/generations",
			"/v1/ai/language-model",
			"/v3/ai/language-model",
			"/v4/ai/language-model",
		])("allows POST %s without changing model IDs", async (path) => {
			const response = await request(path, {
				headers: {
					authorization: `Bearer ${token}`,
					"ai-language-model-id": "auto",
				},
			});
			await response.text();
			const [target, init] = mocks.fetch.mock.calls[0] as [URL, RequestInit];
			expect(target.pathname).toBe(
				path === "/run" ? "/v1/chat/completions" : path,
			);
			expect(init.headers).toBeInstanceOf(Headers);
			expect((init.headers as Headers).get("ai-language-model-id")).toBe(
				"auto",
			);
			expect(await new Response(init.body).text()).toBe(body);
		});
		it.each(["/v1/models", "/v1/ai/config", "/v3/ai/config", "/v4/ai/config"])(
			"allows GET %s",
			async (path) => {
				await (await request(path, { method: "GET", body: undefined })).text();
				expect(mocks.fetch).toHaveBeenCalledOnce();
			},
		);
		it.each([
			"/v1/credits",
			"/v1/keys",
			"/v1/ai/credits",
			"/v1/accounts",
			"//evil.test/v1/models",
			"/v1/messages/extra",
			"/v2/ai/language-model",
		])("rejects %s before upstream", async (path) => {
			expect((await request(path)).status).toBe(404);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it("rejects wrong methods, redirects, and invalid run bodies", async () => {
			expect((await request("/v1/models")).status).toBe(404);
			expect((await request("/run", { body: "bad json" })).status).toBe(400);
			mocks.fetch.mockResolvedValue(
				new Response(null, {
					status: 302,
					headers: { location: "https://evil.test" },
				}),
			);
			expect((await request()).status).toBe(502);
			expect(mocks.fetch.mock.calls[0][1].redirect).toBe("manual");
		});
		it("returns inference errors unchanged without logging bodies", async () => {
			mocks.fetch.mockResolvedValue(
				new Response("private error", { status: 429 }),
			);
			const response = await request();
			expect(response.status).toBe(429);
			expect(await response.text()).toBe("private error");
			expect(mocks.record).toHaveBeenCalledWith(
				expect.objectContaining({ outcome: "upstream_error", cost: null }),
			);
			expect(
				JSON.stringify([mocks.record.mock.calls, mocks.warn.mock.calls]),
			).not.toContain("private error");
		});
		it("uses sanitized transport and configuration errors", async () => {
			mocks.fetch.mockRejectedValue(new Error("sensitive URL and credentials"));
			expect(await (await request()).text()).not.toContain("sensitive");
			vi.stubEnv("LLM_GATEWAY_API_KEY", "");
			expect((await request()).status).toBe(503);
		});
	});
}

describe("stream forwarding", () => {
	it("delivers the first chunk before upstream completion and preserves every byte", async () => {
		let upstream!: ReadableStreamDefaultController<Uint8Array>;
		const first = new TextEncoder().encode(
			'data: {"choices":[{"delta":{"content":"private 🔒"}}]}\n\n',
		);
		const last = new TextEncoder().encode(
			'data: {"choices":[],"usage":{"cost":0.2}}\n\ndata: [DONE]\n\n',
		);
		mocks.fetch.mockResolvedValue(
			new Response(
				new ReadableStream({
					start(controller) {
						upstream = controller;
						controller.enqueue(first);
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			),
		);
		const response = await proxyAIRequest(
			new Request("https://ploy.test/ai/v1/messages", {
				method: "POST",
				body,
				headers: { authorization: `Bearer ${token}` },
			}),
		);
		const reader = response.body!.getReader();
		expect((await reader.read()).value).toEqual(first);
		expect(mocks.record).not.toHaveBeenCalled();
		upstream.enqueue(last);
		upstream.close();
		expect((await reader.read()).value).toEqual(last);
		expect((await reader.read()).done).toBe(true);
		expect(mocks.record).toHaveBeenCalledOnce();
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({
				cost: "0.2",
				outcome: "completed",
				finalUsageMissing: false,
			}),
		);
	});
	it.each(["reader", "signal"])(
		"aborts upstream and finalizes once on %s cancellation",
		async (mode) => {
			const cancel = vi.fn();
			mocks.fetch.mockResolvedValue(
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(
									'data: {"choices":[],"usage":{"cost":0.1}}\n\n',
								),
							);
						},
						cancel,
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
			);
			const controller = new AbortController();
			const response = await proxyAIRequest(
				new Request("https://ploy.test/ai/v1/messages", {
					method: "POST",
					body,
					headers: { authorization: `Bearer ${token}` },
					signal: controller.signal,
				}),
			);
			const reader = response.body!.getReader();
			await reader.read();
			if (mode === "reader") {
				await reader.cancel();
			} else {
				controller.abort();
				await reader.read();
			}
			expect(mocks.fetch.mock.calls[0][1].signal.aborted).toBe(true);
			expect(cancel).toHaveBeenCalledOnce();
			expect(mocks.record).toHaveBeenCalledOnce();
			const event = mocks.record.mock.calls[0][0] as AIUsageEvent;
			expect(event).toMatchObject({ outcome: "cancelled", cost: "0.1" });
		},
	);
});

describe("stateless Responses proxy", () => {
	async function responses(payload: unknown, routes = publicRoutes) {
		return await routes.request("https://ploy.test/ai/v1/responses", {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(payload),
		});
	}
	it.each([publicRoutes, internalRoutes])(
		"forwards JSON response with forced stateless storage and unchanged model",
		async (routes) => {
			mocks.fetch.mockResolvedValue(
				Response.json({
					id: "resp_test",
					object: "response",
					status: "completed",
					model: "model/test",
					output: [],
					usage: { input_tokens: 12, output_tokens: 8, cost: "0.04" },
				}),
			);
			const response = await responses(
				{ model: "model/test", input: "private prompt" },
				routes,
			);
			expect(response.status).toBe(200);
			expect((await response.json()).id).toBe("resp_test");
			const [target, init] = mocks.fetch.mock.calls[0] as [URL, RequestInit];
			expect(target.pathname).toBe("/v1/responses");
			expect(JSON.parse(String(init.body))).toEqual({
				model: "model/test",
				input: "private prompt",
				store: false,
			});
			expect(mocks.record).toHaveBeenCalledWith(
				expect.objectContaining({
					inputTokens: 12,
					outputTokens: 8,
					cost: "0.04",
					finalUsageMissing: false,
				}),
			);
		},
	);
	it.each([
		{ store: true },
		{ background: true },
		{ previous_response_id: "other-tenant" },
		{ conversation: "other-tenant" },
	])("rejects stateful shared-account operations %j", async (options) => {
		expect(
			(await responses({ model: "model/test", input: "prompt", ...options }))
				.status,
		).toBe(400);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
	it("forwards web search with its sources and meters its cost", async () => {
		const payload = {
			model: "model/test",
			input: "What is the current release?",
			tools: [
				{ type: "function", name: "list", parameters: {} },
				{ type: "web_search", external_web_access: true },
			],
			tool_choice: { type: "web_search" },
		};
		const answer = {
			id: "resp_test",
			model: "model/test",
			status: "completed",
			output: [
				{ type: "web_search_call", id: "ws_1", status: "completed" },
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "Release 26",
							annotations: [
								{ type: "url_citation", url: "https://example.com/26" },
							],
						},
					],
				},
			],
			usage: { input_tokens: 12, output_tokens: 8, cost: "0.0104" },
		};
		mocks.fetch.mockResolvedValue(Response.json(answer));
		const response = await responses(payload);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(answer);
		expect(JSON.parse(String(mocks.fetch.mock.calls[0][1].body))).toEqual({
			...payload,
			store: false,
		});
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({ cost: "0.0104", meteringOutcome: "priced" }),
		);
	});
	it("passes on a failed web search request", async () => {
		mocks.fetch.mockResolvedValue(
			Response.json({ error: { message: "unavailable" } }, { status: 502 }),
		);
		const response = await responses({
			model: "model/test",
			input: "prompt",
			tools: [{ type: "web_search" }],
		});
		expect(response.status).toBe(502);
		await response.text();
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({ status: 502, outcome: "upstream_error" }),
		);
	});
	it("forwards SSE bytes and meters nested terminal response usage", async () => {
		const body =
			'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"private text"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_test","model":"model/test","status":"completed","usage":{"input_tokens":12,"output_tokens":8,"cost":"0.04"}}}\n\n';
		mocks.fetch.mockResolvedValue(
			new Response(body, { headers: { "content-type": "text/event-stream" } }),
		);
		const response = await responses({
			model: "model/test",
			input: "prompt",
			stream: true,
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(body);
		expect(mocks.record).toHaveBeenCalledWith(
			expect.objectContaining({
				inputTokens: 12,
				outputTokens: 8,
				cost: "0.04",
				finalUsageMissing: false,
				outcome: "completed",
			}),
		);
	});
	it("does not expose response retrieval or deletion", async () => {
		for (const method of ["GET", "DELETE"]) {
			const response = await publicRoutes.request(
				"https://ploy.test/ai/v1/responses/resp_other",
				{ method, headers: { authorization: `Bearer ${token}` } },
			);
			expect(response.status).toBe(404);
		}
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
});
