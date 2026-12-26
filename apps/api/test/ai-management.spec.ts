import { OpenAPIHono } from "@hono/zod-openapi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { exactColumns } from "@meetploy/db/testing/exact-columns";
import { verifyAIToken } from "@meetploy/shared";

import {
	issueAIDelegation,
	revokeAIDelegation,
} from "../../../packages/tools/src/ai-delegation.js";
import { aiManagementRoutes } from "../src/routes/ai-management.js";

import type { ServerTypes } from "@/vars.js";

const mocks = vi.hoisted(() => ({
	membership: vi.fn(),
	project: vi.fn(),
	deployment: vi.fn(),
	insert: vi.fn(),
	values: vi.fn(),
	update: vi.fn(),
	set: vi.fn(),
	where: vi.fn(),
	returning: vi.fn(),
	proxy: vi.fn(),
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	db: {
		query: {
			userOrganization: { findFirst: mocks.membership },
			project: { findFirst: mocks.project },
			deployment: { findFirst: mocks.deployment },
		},
		insert: mocks.insert,
		update: mocks.update,
	},
}));
vi.mock("@meetploy/tools", () => ({
	issueAIDelegation,
	revokeAIDelegation,
	proxyAIRequest: mocks.proxy,
}));
const input = {
	tenantId: "tenant",
	taskId: "task",
	models: ["provider/cheap"],
	ttlSeconds: 600,
	maxRequests: 2,
};
const membership = {
	role: "owner",
	organization: { status: "active", plan: "pro" },
};
let authenticated = true;
let expiresAt: number;
function app() {
	const result = new OpenAPIHono<ServerTypes>();
	result.use("*", async (c, next) => {
		if (authenticated) {
			c.set("user", { id: "operator" } as NonNullable<
				ServerTypes["Variables"]["user"]
			>);
			c.set("session", { expiresAt: new Date(expiresAt) } as NonNullable<
				ServerTypes["Variables"]["session"]
			>);
		}
		await next();
	});
	result.route("/orgs", aiManagementRoutes);
	return result;
}
async function request(
	suffix = "/delegations",
	body: unknown = input,
	method = "POST",
	orgId = "org",
	projectId = "project",
) {
	return await app().request(
		`https://ploy.test/orgs/${orgId}/projects/${projectId}/ai${suffix}`,
		{
			method,
			headers: {
				"content-type": "application/json",
				...(method === "GET"
					? {}
					: {
							"content-length": String(Buffer.byteLength(JSON.stringify(body))),
						}),
			},
			body: method === "GET" ? undefined : JSON.stringify(body),
		},
	);
}
beforeEach(() => {
	vi.resetAllMocks();
	authenticated = true;
	expiresAt = Date.now() + 20_000;
	vi.stubEnv("NODE_ENV", "test");
	vi.stubEnv("PLOY_AI_TOKEN_SECRET", "management-fixture-secret");
	mocks.membership.mockResolvedValue(membership);
	mocks.project.mockImplementation(async ({ where }) =>
		where.id === "project" && where.organizationId === "org"
			? { id: "project", ai: true, requestLogs: "full" }
			: undefined,
	);
	mocks.deployment.mockResolvedValue({ id: "deployment" });
	mocks.insert.mockReturnValue({ values: mocks.values });
	mocks.update.mockReturnValue({ set: mocks.set });
	mocks.set.mockReturnValue({ where: mocks.where });
	mocks.where.mockReturnValue({ returning: mocks.returning });
	mocks.returning.mockResolvedValue([{ id: "grant" }]);
	mocks.proxy.mockImplementation(async () =>
		Response.json({ data: [{ id: "actual/cheap", pricing: { input: 0.1 } }] }),
	);
});
afterEach(() => {
	vi.unstubAllEnvs();
});
describe("platform-login AI management", () => {
	it.each(["owner", "admin"])(
		"mints bounded task tokens for %s, never project credentials",
		async (role) => {
			mocks.membership.mockResolvedValue({ ...membership, role });
			const response = await request();
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			const result = await response.json();
			expect(result.expiresAt).toBe(expiresAt);
			expect(await verifyAIToken(result.token)).toMatchObject({
				typ: "ai-delegated",
				projectId: "project",
				exp: expiresAt,
				delegation: {
					tenantId: "tenant",
					taskId: "task",
					maxRequests: 2,
					models: input.models,
					grantId: result.grantId,
				},
			});
			expect(mocks.membership).toHaveBeenCalledWith(
				expect.objectContaining({
					where: { userId: { eq: "operator" }, organizationId: { eq: "org" } },
				}),
			);
			expect(mocks.values).toHaveBeenCalledWith(
				expect.objectContaining({
					projectId: "project",
					deploymentId: undefined,
					tenantId: "tenant",
					taskId: "task",
				}),
			);
		},
	);
	it.each(["member", "viewer"])(
		"denies %s for issue/revoke/config/catalog",
		async (role) => {
			mocks.membership.mockResolvedValue({ ...membership, role });
			for (const [path, body, method] of [
				["/delegations", input, "POST"],
				["/delegations/grant/revoke", { confirmation: "REVOKE" }, "POST"],
				["/configuration", { enabled: true }, "PATCH"],
				["/models", undefined, "GET"],
			] as const) {
				expect((await request(path, body, method)).status).toBe(403);
			}
			expect(mocks.insert).not.toHaveBeenCalled();
			expect(mocks.update).not.toHaveBeenCalled();
			expect(mocks.proxy).not.toHaveBeenCalled();
		},
	);
	it("rejects missing/expired login, nonmembership, deleted organizations and foreign project paths", async () => {
		authenticated = false;
		expect((await request()).status).toBe(401);
		authenticated = true;
		expiresAt = Date.now() - 1;
		expect((await request()).status).toBe(401);
		expiresAt = Date.now() + 60_000;
		mocks.membership.mockResolvedValue(undefined);
		expect((await request()).status).toBe(404);
		mocks.membership.mockResolvedValue({
			...membership,
			organization: { ...membership.organization, status: "deleted" },
		});
		expect((await request()).status).toBe(404);
		mocks.membership.mockResolvedValue(membership);
		expect(
			(await request("/delegations", input, "POST", "foreign")).status,
		).toBe(404);
		expect(
			(await request("/delegations", input, "POST", "org", "foreign")).status,
		).toBe(404);
		expect(mocks.insert).not.toHaveBeenCalled();
	});
	it("stores neither tenant nor expiry with request logs off", async () => {
		mocks.project.mockResolvedValue({
			id: "project",
			ai: true,
			requestLogs: "off",
		});
		const { token, expiresAt: exact } = await (await request()).json();
		expect(await verifyAIToken(token)).toMatchObject({
			exp: exact,
			delegation: { tenantId: "tenant", taskId: "task" },
		});
		const [row] = mocks.values.mock.lastCall as [Record<string, unknown>];
		expect(row).toMatchObject({ tenantId: "", taskId: "" });
		expect(row.expiresAt).not.toEqual(new Date(exact));
		expect(exactColumns(row)).toEqual([]);
	});
	it("pins optional deployment to the same project", async () => {
		const response = await request("/delegations", {
			...input,
			deploymentId: "deployment",
		});
		expect(response.status).toBe(200);
		expect(await verifyAIToken((await response.json()).token)).toMatchObject({
			deploymentId: "deployment",
		});
		expect(mocks.deployment).toHaveBeenCalledWith({
			where: { id: "deployment", projectId: "project" },
			columns: { id: true },
		});
		mocks.deployment.mockResolvedValue(undefined);
		expect(
			(await request("/delegations", { ...input, deploymentId: "foreign" }))
				.status,
		).toBe(404);
	});
	it.each([
		{ ttlSeconds: 601 },
		{ models: [] },
		{ exp: 9999999999999 },
		{ projectId: "foreign" },
		{ maxRequests: 0 },
		{ rate: { requests: 1, windowSeconds: 601 } },
		{ rate: { requests: 1, windowSeconds: 1, extra: true } },
	])("rejects malformed or override scope %j", async (patch) => {
		expect((await request("/delegations", { ...input, ...patch })).status).toBe(
			400,
		);
		expect(mocks.insert).not.toHaveBeenCalled();
	});
	it("rejects serialized scope overflow and body overflow", async () => {
		expect(
			(
				await request("/delegations", {
					...input,
					models: Array.from({ length: 100 }, () => "x".repeat(256)),
				})
			).status,
		).toBe(400);
		expect(
			(
				await request("/delegations", {
					...input,
					tenantId: "x".repeat(70_000),
				})
			).status,
		).toBe(413);
		expect(mocks.insert).not.toHaveBeenCalled();
	});
	it("requires explicit revoke confirmation and keeps revocation usable after AI is disabled", async () => {
		expect((await request("/delegations/grant/revoke", {})).status).toBe(400);
		mocks.project.mockResolvedValue({ id: "project", ai: false });
		mocks.membership.mockResolvedValue({
			...membership,
			organization: { status: "active", plan: "free" },
		});
		for (const requestCount of [0, 2]) {
			mocks.returning.mockResolvedValue([{ requestCount }]);
			const response = await request("/delegations/grant/revoke", {
				confirmation: "REVOKE",
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ revoked: true });
		}
		mocks.returning.mockResolvedValue([]);
		expect(
			(await request("/delegations/foreign/revoke", { confirmation: "REVOKE" }))
				.status,
		).toBe(404);
	});
	it("enables only eligible own projects without changing billing and permits disabling free projects", async () => {
		expect(
			(await request("/configuration", { enabled: true }, "PATCH")).status,
		).toBe(200);
		expect(mocks.set).toHaveBeenCalledWith({ ai: true });
		mocks.membership.mockResolvedValue({
			...membership,
			organization: { status: "active", plan: "free" },
		});
		expect(
			(await request("/configuration", { enabled: true }, "PATCH")).status,
		).toBe(403);
		expect(
			(await request("/configuration", { enabled: false }, "PATCH")).status,
		).toBe(200);
		expect(mocks.set).toHaveBeenLastCalledWith({ ai: false });
	});
	it("gets the actual catalog with an internal short-lived project token, never returning that token", async () => {
		const response = await request("/models", undefined, "GET");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			data: [{ id: "actual/cheap", pricing: { input: 0.1 } }],
		});
		const upstream = mocks.proxy.mock.calls[0][0] as Request;
		expect(new URL(upstream.url).pathname).toBe("/ai/v1/models");
		const token = upstream.headers.get("authorization")!.slice(7);
		expect(await verifyAIToken(token)).toMatchObject({
			typ: "ai",
			projectId: "project",
		});
		expect(mocks.insert).not.toHaveBeenCalled();
	});
});

it("sanitizes catalog transport failures without falling back to inference or exposing upstream bodies", async () => {
	mocks.proxy.mockResolvedValue(
		Response.json({ message: "private-upstream-details" }, { status: 503 }),
	);
	const response = await request("/models", undefined, "GET");
	expect(response.status).toBe(502);
	expect(await response.text()).not.toContain("private-upstream-details");
	expect(mocks.insert).not.toHaveBeenCalled();
});
