import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	createAIToken,
	createDelegatedAIToken,
	verifyAIToken,
} from "@meetploy/shared";

import { proxyAIRequest } from "../../../packages/tools/src/ai-gateway.js";
import { aiRoutes as internalRoutes } from "../../internal/src/routes/ai/proxy.js";
import { aiRoutes as publicRoutes } from "../src/routes/ai.js";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	deployment: vi.fn(),
	grant: vi.fn(),
	insert: vi.fn(),
	values: vi.fn(),
	update: vi.fn(),
	set: vi.fn(),
	where: vi.fn(),
	returning: vi.fn(),
	record: vi.fn(),
	fetch: vi.fn(),
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	db: {
		query: {
			project: { findFirst: mocks.project },
			deployment: { findFirst: mocks.deployment },
			aiDelegation: { findFirst: mocks.grant },
		},
		insert: mocks.insert,
		update: mocks.update,
	},
}));
vi.mock("../../../packages/tools/src/ai-usage.js", () => ({
	recordAIUsage: mocks.record,
}));
vi.mock("@meetploy/tools", () => ({ proxyAIRequest }));

let owner: string;
let delegated: string;
let expiresAt: number;
const scope = {
	grantId: "grant",
	tenantId: "tenant",
	taskId: "task",
	models: ["allowed/model"],
	maxRequests: 2,
	rate: { requests: 1, windowSeconds: 10 },
};
const input = {
	tenantId: "tenant",
	taskId: "task",
	models: ["allowed/model"],
	ttlSeconds: 600,
};
beforeEach(async () => {
	vi.resetAllMocks();
	vi.stubEnv("NODE_ENV", "test");
	vi.stubEnv(
		"PLOY_AI_TOKEN_SECRET",
		"ai-delegation-test-secret-not-for-production",
	);
	vi.stubEnv("LLM_GATEWAY_API_KEY", "upstream-key");
	vi.stubEnv("LLM_GATEWAY_BASE_URL", "https://upstream.test");
	vi.stubGlobal("fetch", mocks.fetch);
	mocks.project.mockResolvedValue({
		id: "project",
		organizationId: "org",
		ai: true,
		status: "active",
		organization: { status: "active", plan: "pro" },
	});
	mocks.deployment.mockResolvedValue({ id: "deployment" });
	mocks.insert.mockReturnValue({ values: mocks.values });
	mocks.update.mockReturnValue({ set: mocks.set });
	mocks.set.mockReturnValue({ where: mocks.where });
	mocks.where.mockReturnValue({ returning: mocks.returning });
	mocks.returning.mockResolvedValue([{ id: "grant" }]);
	mocks.fetch.mockImplementation(async () =>
		Response.json({ model: "allowed/model", usage: { cost: "0.03" } }),
	);
	owner = await createAIToken("project", "deployment", 30_000);
	const parent = (await verifyAIToken(owner))!;
	({ token: delegated, expiresAt } = await createDelegatedAIToken(
		parent,
		scope,
		600,
	));
	mocks.grant.mockResolvedValue({
		...scope,
		projectId: "project",
		deploymentId: "deployment",
		expiresAt: new Date(expiresAt),
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

for (const [name, routes] of [
	["public", publicRoutes],
	["internal", internalRoutes],
] as const) {
	describe(`${name} delegated AI broker`, () => {
		async function request(
			path: string,
			credential = owner,
			value: unknown = input,
			extra: Record<string, string> = {},
		) {
			return await routes.request(`https://ploy.test/ai${path}`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${credential}`,
					"content-type": "application/json",
					...extra,
				},
				body: JSON.stringify(value),
			});
		}
		it("issues platform-signed bounded credentials with pinned ownership", async () => {
			const response = await request("/delegate", owner, {
				...input,
				projectId: "spoof",
				deploymentId: "spoof",
				exp: Date.now() + 1e9,
			});
			expect(response.status).toBe(200);
			const result = await response.json();
			expect(result.expiresAt).toBe((await verifyAIToken(owner))!.exp);
			expect(await verifyAIToken(result.token)).toMatchObject({
				typ: "ai-delegated",
				projectId: "project",
				deploymentId: "deployment",
				exp: result.expiresAt,
				delegation: {
					grantId: result.grantId,
					tenantId: "tenant",
					taskId: "task",
					models: input.models,
				},
			});
			expect(mocks.values).toHaveBeenCalledWith(
				expect.objectContaining({
					id: result.grantId,
					projectId: "project",
					deploymentId: "deployment",
					tenantId: "tenant",
					taskId: "task",
					expiresAt: new Date(result.expiresAt),
				}),
			);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it.each([
			{ ttlSeconds: 601 },
			{ ttlSeconds: 0 },
			{ ttlSeconds: 1.5 },
			{ models: [] },
			{ models: ["allowed/model", 1] },
			{ tenantId: "" },
			{ taskId: "" },
			{ maxRequests: -1 },
			{ maxRequests: 0 },
			{ rate: { requests: 1, windowSeconds: 601 } },
			{ rate: null },
		])("rejects invalid scope %j", async (patch) => {
			expect(
				(await request("/delegate", owner, { ...input, ...patch })).status,
			).toBe(400);
			expect(mocks.insert).not.toHaveBeenCalled();
		});
		it.each([
			{ model: "@prompt/support", messages: [] },
			{ model: "allowed/model", prompt: { id: "support" }, messages: [] },
		])(
			"rejects stored prompts even when the delegation lists the model %j",
			async (payload) => {
				const promptScope = {
					...scope,
					models: ["allowed/model", "@prompt/support"],
				};
				const { token } = await createDelegatedAIToken(
					(await verifyAIToken(owner))!,
					promptScope,
					600,
				);
				mocks.grant.mockResolvedValue({
					...promptScope,
					projectId: "project",
					deploymentId: "deployment",
					expiresAt: new Date(expiresAt),
				});
				const response = await request("/v1/chat/completions", token, payload);
				expect(response.status).toBe(400);
				expect(mocks.update).not.toHaveBeenCalled();
				expect(mocks.fetch).not.toHaveBeenCalled();
			},
		);
		it("forbids delegated credential minting and revocation", async () => {
			expect((await request("/delegate", delegated)).status).toBe(403);
			expect(
				(await request("/delegate/revoke", delegated, { grantId: "grant" }))
					.status,
			).toBe(403);
			expect(mocks.insert).not.toHaveBeenCalled();
			expect(mocks.update).not.toHaveBeenCalled();
		});
		it("requires Bearer owner auth, not query or x-api-key", async () => {
			const response = await routes.request("https://ploy.test/ai/delegate", {
				method: "POST",
				headers: { "x-api-key": owner },
				body: JSON.stringify(input),
			});
			expect(response.status).toBe(403);
			expect(mocks.insert).not.toHaveBeenCalled();
		});
		it.each([
			"/run",
			"/v1/chat/completions",
			"/v1/messages",
			"/v1/embeddings",
			"/v1/images/generations",
			"/v1/search",
			"/v1/responses",
		])("enforces and consumes exact model scope on %s", async (path) => {
			const response = await request(
				path,
				delegated,
				{ model: "allowed/model", input: "private", messages: [] },
				{
					"x-ploy-tenant-id": "spoof",
					"x-task-id": "spoof",
					"x-project-id": "spoof",
					"x-llmgateway-tenant-id": "spoof",
				},
			);
			expect(response.status).toBe(200);
			await response.text();
			expect(mocks.update).toHaveBeenCalledOnce();
			const headers = mocks.fetch.mock.calls[0][1].headers as Headers;
			for (const header of [
				"x-ploy-tenant-id",
				"x-task-id",
				"x-project-id",
				"x-llmgateway-tenant-id",
			]) {
				expect(headers.has(header)).toBe(false);
			}
			expect(headers.get("x-llmgateway-ploy-tenant")).toBe("tenant");
			expect(headers.get("x-llmgateway-ploy-task")).toBe("task");
			expect(headers.get("x-llmgateway-ploy-grant")).toBe("grant");
			expect(headers.has("x-llmgateway-app-tenant-id")).toBe(false);
			expect(mocks.record.mock.calls[0][0]).not.toHaveProperty("attribution");
			expect(mocks.record).toHaveBeenCalledWith(
				expect.objectContaining({
					tenantId: "tenant",
					taskId: "task",
					grantId: "grant",
					projectId: "project",
					deploymentId: "deployment",
				}),
			);
			if (path === "/v1/responses") {
				expect(JSON.parse(mocks.fetch.mock.calls[0][1].body).store).toBe(false);
			}
		});
		it.each([{}, { model: "forbidden/model" }, { model: ["allowed/model"] }])(
			"rejects model spoofing %j",
			async (body) => {
				expect((await request("/v1/messages", delegated, body)).status).toBe(
					403,
				);
				expect(mocks.fetch).not.toHaveBeenCalled();
				expect(mocks.update).not.toHaveBeenCalled();
			},
		);
		it("rejects model override headers and provider protocol routes", async () => {
			expect(
				(
					await request(
						"/v1/messages",
						delegated,
						{ model: "allowed/model" },
						{ "ai-language-model-id": "other" },
					)
				).status,
			).toBe(403);
			expect(
				(
					await request("/v3/ai/language-model", delegated, {
						model: "allowed/model",
					})
				).status,
			).toBe(403);
			expect(
				(
					await routes.request("https://ploy.test/ai/v1/models", {
						headers: { authorization: `Bearer ${delegated}` },
					})
				).status,
			).toBe(403);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it("counts each web search on the grant, bills its price and refuses it without room", async () => {
			const search = { model: "perplexity-search", query: "newest Go release" };
			const refused = await request("/v1/search", delegated, search);
			expect(refused.status).toBe(403);
			expect(mocks.update).not.toHaveBeenCalled();
			const searchScope = {
				...scope,
				models: ["allowed/model", "perplexity-search"],
				maxRequests: 1,
			};
			const { token } = await createDelegatedAIToken(
				(await verifyAIToken(owner))!,
				searchScope,
				600,
			);
			mocks.grant.mockResolvedValue({
				...searchScope,
				projectId: "project",
				deploymentId: "deployment",
				expiresAt: new Date(expiresAt),
			});
			const answer = {
				model: "perplexity/perplexity-search",
				results: [
					{ title: "Go", url: "https://go.dev/dl/", snippet: "1.27.5" },
				],
				usage: { cost: 0.005 },
			};
			mocks.fetch.mockResolvedValue(Response.json(answer));
			const response = await request("/v1/search", token, search);
			expect(await response.json()).toEqual(answer);
			expect(new URL(String(mocks.fetch.mock.calls[0][0])).pathname).toBe(
				"/v1/search",
			);
			expect(mocks.update).toHaveBeenCalledOnce();
			expect(mocks.record).toHaveBeenCalledWith(
				expect.objectContaining({
					route: "/v1/search",
					taskId: "task",
					cost: "0.005",
					meteringOutcome: "priced",
				}),
			);
			mocks.returning.mockResolvedValue([]);
			expect((await request("/v1/search", token, search)).status).toBe(429);
			expect(mocks.fetch).toHaveBeenCalledOnce();
		});
		it("denies revoked or missing grants and exhausted atomic reservations", async () => {
			mocks.grant.mockResolvedValue(undefined);
			expect(
				(await request("/v1/messages", delegated, { model: "allowed/model" }))
					.status,
			).toBe(403);
			mocks.grant.mockResolvedValue({
				deploymentId: "deployment",
				expiresAt: new Date(expiresAt),
			});
			mocks.returning.mockResolvedValue([]);
			expect(
				(await request("/v1/messages", delegated, { model: "allowed/model" }))
					.status,
			).toBe(429);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
		it("rejects mismatched stored deployment or expiry", async () => {
			for (const patch of [
				{ deploymentId: "other", expiresAt: new Date(expiresAt) },
				{ deploymentId: "deployment", expiresAt: new Date(expiresAt + 1) },
			]) {
				mocks.grant.mockResolvedValue(patch);
				expect(
					(await request("/v1/messages", delegated, { model: "allowed/model" }))
						.status,
				).toBe(403);
			}
		});
		it.each([0, 2])(
			"revokes with the final count %i from the revoking statement alone and is idempotent",
			async (requestCount) => {
				mocks.returning.mockResolvedValue([{ requestCount }]);
				for (let i = 1; i <= 2; i++) {
					const response = await request("/delegate/revoke", owner, {
						grantId: "grant",
					});
					expect(response.status).toBe(200);
					expect(await response.json()).toEqual({
						revoked: true,
						requestCount,
					});
					expect(mocks.update).toHaveBeenCalledTimes(i);
				}
				expect(mocks.grant).not.toHaveBeenCalled();
				expect(mocks.fetch).not.toHaveBeenCalled();
			},
		);
		it("answers 404 for a grant it may not revoke and 400 without one", async () => {
			mocks.returning.mockResolvedValue([]);
			expect(
				(await request("/delegate/revoke", owner, { grantId: "foreign" }))
					.status,
			).toBe(404);
			expect((await request("/delegate/revoke", owner, {})).status).toBe(400);
		});
		it("still rejects all shared Responses storage and hosted tools", async () => {
			for (const patch of [
				{ store: true },
				{ background: true },
				{ previous_response_id: "other" },
				{ conversation: "other" },
				{ input: [{ type: "input_file", file_id: "other" }] },
				{ tools: [{ type: "web_search" }] },
			]) {
				expect(
					(
						await request("/v1/responses", delegated, {
							model: "allowed/model",
							input: "prompt",
							...patch,
						})
					).status,
				).toBe(400);
			}
			expect(mocks.fetch).not.toHaveBeenCalled();
			expect(mocks.update).not.toHaveBeenCalled();
		});
		it("fails closed when the delegation store fails", async () => {
			mocks.grant.mockRejectedValue(new Error("store unavailable"));
			const response = await request("/v1/messages", delegated, {
				model: "allowed/model",
			});
			expect(response.status).toBe(500);
			expect(mocks.fetch).not.toHaveBeenCalled();
		});
	});
}

it("bounds delegated request bodies before model parsing or store admission", async () => {
	const response = await publicRoutes.request(
		"https://ploy.test/ai/v1/messages",
		{
			method: "POST",
			headers: { authorization: `Bearer ${delegated}` },
			body: " ".repeat(16 * 1024 * 1024 + 1),
		},
	);
	expect(response.status).toBe(413);
	expect(mocks.grant).not.toHaveBeenCalled();
	expect(mocks.fetch).not.toHaveBeenCalled();
});

it.each([
	{ input: [{ type: "item_reference", id: "other-tenant" }] },
	{ input: [{ nested: { file_id: "other-tenant" } }] },
	{ input: [{ nested: { file_ids: ["other-tenant"] } }] },
	{ tools: [{ type: "file_search", vector_store_ids: ["other-tenant"] }] },
	{ tools: [{ type: "code_interpreter" }] },
])(
	"rejects nested shared-account references and hosted tools for broad and delegated callers: %j",
	async (patch) => {
		for (const routes of [publicRoutes, internalRoutes]) {
			for (const credential of [owner, delegated]) {
				const response = await routes.request(
					"https://ploy.test/ai/v1/responses",
					{
						method: "POST",
						headers: { authorization: `Bearer ${credential}` },
						body: JSON.stringify({
							model: "allowed/model",
							input: "prompt",
							...patch,
						}),
					},
				);
				expect(response.status).toBe(400);
			}
		}
		expect(mocks.fetch).not.toHaveBeenCalled();
	},
);

it("scans large Responses arrays without argument-stack overflow", async () => {
	const response = await publicRoutes.request(
		"https://ploy.test/ai/v1/responses",
		{
			method: "POST",
			headers: { authorization: `Bearer ${delegated}` },
			body: JSON.stringify({
				model: "allowed/model",
				input: Array.from({ length: 160_000 }, () => null),
			}),
		},
	);
	expect(response.status).toBe(200);
	await response.text();
	expect(mocks.fetch).toHaveBeenCalledOnce();
});

it("rejects oversized serialized scope before issuing a bearer credential", async () => {
	const response = await publicRoutes.request("https://ploy.test/ai/delegate", {
		method: "POST",
		headers: { authorization: `Bearer ${owner}` },
		body: JSON.stringify({
			...input,
			models: Array.from({ length: 100 }, () => "x".repeat(256)),
		}),
	});
	expect(response.status).toBe(400);
	expect(mocks.insert).not.toHaveBeenCalled();
});

it("rejects expired delegated credentials before consulting the store", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(expiresAt);
	const response = await publicRoutes.request(
		"https://ploy.test/ai/v1/messages",
		{
			method: "POST",
			headers: { authorization: `Bearer ${delegated}` },
			body: JSON.stringify({ model: "allowed/model" }),
		},
	);
	expect(response.status).toBe(401);
	expect(mocks.grant).not.toHaveBeenCalled();
	expect(mocks.fetch).not.toHaveBeenCalled();
});
function registerDelegatedRoutingTests(): void {
	describe("delegated model routing boundary", () => {
		const selectors = [
			"models",
			"fallback",
			"fallback_models",
			"fallbackModels",
			"fallbacks",
			"routing",
			"routing_config",
			"routingConfig",
			"provider",
			"providers",
			"provider_options",
			"providerOptions",
			"extra_body",
			"extraBody",
		];
		it.each(selectors)(
			"rejects top-level %s before grant consumption or upstream on every delegated inference route",
			async (field) => {
				for (const routes of [publicRoutes, internalRoutes]) {
					for (const path of [
						"/run",
						"/v1/chat/completions",
						"/v1/messages",
						"/v1/responses",
						"/v1/embeddings",
						"/v1/images/generations",
					]) {
						const response = await routes.request(
							`https://ploy.test/ai${path}`,
							{
								method: "POST",
								headers: { authorization: `Bearer ${delegated}` },
								body: JSON.stringify({
									model: "allowed/model",
									messages: [],
									input: "fixture",
									prompt: "fixture",
									[field]:
										field === "routing"
											? "throughput"
											: [
														"models",
														"fallback_models",
														"fallbackModels",
														"fallbacks",
														"providers",
												  ].includes(field)
												? ["forbidden/flagship"]
												: {
														model: "forbidden/flagship",
														models: ["forbidden/flagship"],
													},
								}),
							},
						);
						expect(response.status, `${path}:${field}`).toBe(403);
					}
				}
				expect(mocks.fetch).not.toHaveBeenCalled();
				expect(mocks.grant).not.toHaveBeenCalled();
				expect(mocks.update).not.toHaveBeenCalled();
			},
		);
		it.each([null, false, [], {}])(
			"rejects selector presence even for an empty or default-like value: %j",
			async (value) => {
				const response = await publicRoutes.request(
					"https://ploy.test/ai/v1/chat/completions",
					{
						method: "POST",
						headers: { authorization: `Bearer ${delegated}` },
						body: JSON.stringify({
							model: "allowed/model",
							messages: [],
							fallbacks: value,
						}),
					},
				);
				expect(response.status).toBe(403);
				expect(mocks.fetch).not.toHaveBeenCalled();
			},
		);
		it("preserves legacy project-token selector passthrough", async () => {
			const body = {
				model: "allowed/model",
				messages: [],
				...Object.fromEntries(
					selectors.map((field) => [field, { model: "legacy/model" }]),
				),
			};
			const response = await publicRoutes.request(
				"https://ploy.test/ai/v1/chat/completions",
				{
					method: "POST",
					headers: { authorization: `Bearer ${owner}` },
					body: JSON.stringify(body),
				},
			);
			expect(response.status).toBe(200);
			await response.text();
			expect(
				await new Response(mocks.fetch.mock.calls[0][1].body).json(),
			).toEqual(body);
		});
		it("does not recursively ban model or routing keys in ordinary tool schemas or arguments", async () => {
			const body = {
				model: "allowed/model",
				input: "fixture",
				tools: [
					{
						type: "function",
						name: "choose_model_metadata",
						parameters: {
							type: "object",
							properties: Object.fromEntries(
								selectors.map((field) => [field, { type: "string" }]),
							),
						},
					},
				],
				metadata: { models: "application data", routing: "application data" },
			};
			const response = await internalRoutes.request(
				"https://ploy.test/ai/v1/responses",
				{
					method: "POST",
					headers: { authorization: `Bearer ${delegated}` },
					body: JSON.stringify(body),
				},
			);
			expect(response.status).toBe(200);
			await response.text();
			expect(JSON.parse(String(mocks.fetch.mock.calls[0][1].body))).toEqual({
				...body,
				store: false,
			});
		});
	});
}
registerDelegatedRoutingTests();
