import { OpenAPIHono } from "@hono/zod-openapi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAIToken } from "@meetploy/shared";

import { proxyAIRequest } from "../../../packages/tools/src/ai-gateway.js";
import { aiRoutes as internalRoutes } from "../../internal/src/routes/ai/proxy.js";
import { aiRoutes as publicRoutes } from "../src/routes/ai.js";
import { devAiRoutes } from "../src/routes/dev-ai.js";

import type { ServerTypes } from "@/vars.js";
import type { AIUsageEvent } from "@meetploy/shared";

const mocks = vi.hoisted(() => ({
	memberships: vi.fn(),
	project: vi.fn(),
	deployment: vi.fn(),
	record: vi.fn(),
	fetch: vi.fn(),
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	db: {
		query: {
			userOrganization: { findMany: mocks.memberships },
			project: { findFirst: mocks.project },
			deployment: { findFirst: mocks.deployment },
		},
	},
}));
vi.mock("../../../packages/tools/src/ai-usage.js", () => ({
	recordAIUsage: mocks.record,
}));
vi.mock("@meetploy/tools", () => ({ proxyAIRequest }));

const organization = { id: "org", status: "active", plan: "pro" };
const appProject = {
	id: "app-project",
	organizationId: "org",
	status: "active",
	ai: true,
	requestLogs: "full",
	organization,
};
const sandboxProject = {
	...appProject,
	id: "sandbox-project",
	deploymentUrl: "dev-ai-sandbox-org",
};
const attributionHeaders = {
	"x-llmgateway-uid": "user-1",
	"x-llmgateway-route": "/api/chat",
	"x-llmgateway-ploy-project": "victim",
};

function devApp() {
	const app = new OpenAPIHono<ServerTypes>();
	app.use("*", async (c, next) => {
		c.set("user", { id: "user" } as NonNullable<
			ServerTypes["Variables"]["user"]
		>);
		await next();
	});
	app.route("/projects", devAiRoutes);
	return app;
}

async function upstreamAttribution(
	routes: typeof publicRoutes,
	path: string,
	token: string,
): Promise<{ headers: Record<string, string>; event: AIUsageEvent }> {
	mocks.fetch.mockClear();
	mocks.record.mockClear();
	const response = await routes.request(`https://ploy.test${path}`, {
		method: "POST",
		body: JSON.stringify({ model: "m", messages: [] }),
		headers: { authorization: `Bearer ${token}`, ...attributionHeaders },
	});
	await response.text();
	expect(response.status).toBe(200);
	const headers = mocks.fetch.mock.calls[0][1].headers as Headers;
	return {
		headers: Object.fromEntries(
			[...headers].filter(([name]) => name.startsWith("x-llmgateway-")),
		),
		event: mocks.record.mock.calls[0][0] as AIUsageEvent,
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("NODE_ENV", "test");
	vi.stubEnv("PLOY_AI_TOKEN_SECRET", "dev-ai-attribution-test-secret-value");
	vi.stubEnv("LLM_GATEWAY_API_KEY", "upstream-key");
	vi.stubEnv("LLM_GATEWAY_BASE_URL", "https://upstream.test");
	vi.stubEnv("API_URL", "https://ploy.test");
	vi.stubGlobal("fetch", mocks.fetch);
	mocks.memberships.mockResolvedValue([{ organization }]);
	mocks.project.mockImplementation(({ where }: { where: { id?: string } }) =>
		Promise.resolve(where.id === "app-project" ? appProject : sandboxProject),
	);
	mocks.deployment.mockImplementation(({ where }: { where: { id?: string } }) =>
		Promise.resolve({ id: where.id ?? "sandbox-deployment" }),
	);
	mocks.record.mockResolvedValue(undefined);
	mocks.fetch.mockImplementation(() =>
		Promise.resolve(Response.json({ model: "m", usage: { cost: "0.01" } })),
	);
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe("local dev AI attribution parity", () => {
	it("attributes ploy dev traffic like a deployed worker", async () => {
		const resolved = await devApp().request(
			"https://ploy.test/projects/resolve-ai-binding",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ projectId: "app-project" }),
			},
		);
		expect(resolved.status).toBe(200);
		const binding = (await resolved.json()) as {
			baseUrl: string;
			token: string;
		};
		const dev = await upstreamAttribution(
			publicRoutes,
			`${new URL(binding.baseUrl).pathname}/chat/completions`,
			binding.token,
		);
		const deployed = await upstreamAttribution(
			internalRoutes,
			"/ai/v1/chat/completions",
			await createAIToken("app-project", "deployment"),
		);

		const appKeys = (headers: Record<string, string>) =>
			Object.entries(headers).filter(([name]) =>
				name.startsWith("x-llmgateway-app-"),
			);
		expect(appKeys(dev.headers)).toEqual(appKeys(deployed.headers));
		expect(dev.event.attribution).toEqual(deployed.event.attribution);
		expect(dev.event.attributionDropped).toBe(1);
		expect(dev.headers).toMatchObject({
			"x-llmgateway-app-uid": "user-1",
			"x-llmgateway-ploy-organization": "org",
			"x-llmgateway-ploy-project": "sandbox-project",
			"x-llmgateway-ploy-deployment": "sandbox-deployment",
		});
		expect(deployed.headers).toMatchObject({
			"x-llmgateway-ploy-project": "app-project",
			"x-llmgateway-ploy-deployment": "deployment",
		});
	});
});
