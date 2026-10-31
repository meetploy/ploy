import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { createPrivateProfileRoutes } from "./private-profiles.js";

import type { ServerTypes } from "@/vars.js";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	role: vi.fn(),
	operate: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	db: { query: { project: { findFirst: mocks.project } } },
	ProjectStatus: { DELETED: "deleted" },
}));
vi.mock("@/middleware/organization-role.js", () => ({
	assertOrganizationManager: mocks.role,
}));
const base = {
	organizationId: "org",
	ownerId: "owner",
	ownerIssuer: "https://identity.example",
	ownerSubject: "subject",
	tenantId: "tenant",
	connectionId: "connection",
	family: "codex",
	provider: "openai",
	providerIssuer: "https://provider.example",
	providerAccountHash: "a".repeat(64),
	version: 1,
	expiresAt: 2_000_000_000_000,
	files: [
		{
			name: "auth.json",
			contentBase64: Buffer.from("dummy-private-secret").toString("base64"),
		},
	],
};
const meta = {
	...base,
	profileId: "profile",
	projectId: "project",
	generation: 1,
	createdAt: 1_999_999_000_000,
	revokedAt: null,
	files: [
		{
			name: "auth.json",
			readonly: true,
			contentBase64: "dummy-private-secret",
		},
	],
	ciphertext: "dummy-private-secret",
};
const lease = {
	leaseId: "lease",
	profileId: "profile",
	projectId: "project",
	organizationId: "org",
	ownerId: "owner",
	connectionId: "connection",
	family: "codex",
	provider: "openai",
	version: 1,
	generation: 1,
	taskId: "task",
	attemptId: "attempt",
	epoch: 1,
	leaseEpoch: 1,
	sandboxId: "sandbox",
	scopeHash: "a".repeat(64),
	hardNotAfter: base.expiresAt - 60_000,
	status: "reserved",
};
function app(authenticated = true) {
	const root = new OpenAPIHono<ServerTypes>();
	root.use("*", async (c, next) => {
		if (authenticated) {
			c.set("user", { id: "operator" } as never);
		}
		await next();
	});
	root.route("/", createPrivateProfileRoutes(mocks.operate));
	return root;
}
function request(path: string, body?: unknown) {
	return new Request("http://local/project/" + path, {
		method: body === undefined ? "GET" : "POST",
		headers: { "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}
beforeEach(() => {
	vi.clearAllMocks();
	mocks.project.mockResolvedValue({ id: "project", organizationId: "org" });
	mocks.role.mockResolvedValue(undefined);
	mocks.operate.mockResolvedValue(meta);
});
function privateProfileApiTests() {
	test("private provision is owner-authorized and response strips secret bytes", async () => {
		const response = await app().request(request("private-profiles", base));
		expect(response.status).toBe(200);
		const result = await response.text();
		expect(result).not.toContain("dummy-private-secret");
		expect(JSON.parse(result)).toMatchObject({
			profileId: "profile",
			files: [{ name: "auth.json", readonly: true }],
		});
		expect(mocks.role).toHaveBeenCalledWith("operator", "org");
	});
	test("requires actual platform authentication before private ingress", async () => {
		const response = await app(false).request(
			request("private-profiles", base),
		);
		expect(response.status).toBe(401);
		expect(mocks.operate).not.toHaveBeenCalled();
	});
	test("pins owning organization and existing project", async () => {
		mocks.project.mockResolvedValue(undefined);
		const response = await app().request(request("private-profiles", base));
		expect(response.status).toBe(404);
		expect(mocks.operate).not.toHaveBeenCalled();
		expect(mocks.project).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					id: "project",
					organizationId: "org",
				}),
			}),
		);
	});
	test("rejects profile path/duplicate/base64/unknown-field attacks without echo", async () => {
		for (const body of [
			{ ...base, path: "/tmp/auth.json" },
			{ ...base, files: [{ ...base.files[0], name: "../auth.json" }] },
			{ ...base, files: [base.files[0], base.files[0]] },
			{
				...base,
				files: [
					{
						name: "auth.json",
						contentBase64: "not base64 dummy-private-secret",
					},
				],
			},
		]) {
			const response = await app().request(request("private-profiles", body));
			expect(response.status).toBe(400);
			expect(await response.text()).toBe('{"code":"PROFILE_INVALID"}');
		}
		expect(mocks.operate).not.toHaveBeenCalled();
	});
	test("metadata GET has no implicit launch or resume action", async () => {
		const response = await app().request(
			request("private-profiles/profile?organizationId=org"),
		);
		expect(response.status).toBe(200);
		expect(mocks.operate).toHaveBeenCalledWith(
			"metadata",
			{ projectId: "project", organizationId: "org", resourceId: "profile" },
			{ organizationId: "org" },
		);
	});
	test("caller lease identity is preserved before any provisioning", async () => {
		mocks.operate.mockResolvedValue(lease);
		const input = {
			organizationId: "org",
			leaseId: "caller-lease",
			taskId: "task",
			attemptId: "attempt",
			epoch: 1,
			leaseEpoch: 1,
			sandboxId: "sandbox",
			expiresAt: base.expiresAt - 60_000,
		};
		const response = await app().request(
			request("private-profiles/profile/leases", input),
		);
		expect(response.status).toBe(200);
		expect(mocks.operate).toHaveBeenCalledWith(
			"lease",
			expect.anything(),
			input,
		);
	});
	test("launch requires exact confirmation and cannot accept caller proof booleans", async () => {
		const response = await app().request(
			request("execution-leases/lease/launch", {
				organizationId: "org",
				confirmation: "other",
				sandboxConfirmation: "sandbox",
			}),
		);
		expect(response.status).toBe(400);
		expect(mocks.operate).not.toHaveBeenCalled();
		const injected = await app().request(
			request("execution-leases/lease/launch", {
				organizationId: "org",
				confirmation: "project",
				sandboxConfirmation: "sandbox",
				verified: true,
			}),
		);
		expect(injected.status).toBe(400);
	});
	test("connection revoke remains version/owner scoped and independent of API lease rows", async () => {
		mocks.operate.mockResolvedValue({
			ownerId: "owner",
			connectionId: "connection",
			version: 2,
			fenceInstalled: true,
			receipts: [],
		});
		const input = {
			organizationId: "org",
			ownerId: "owner",
			version: 2,
			confirmation: "project",
		};
		const response = await app().request(
			request("private-profile-connections/connection/revoke", input),
		);
		expect(response.status).toBe(200);
		expect(mocks.operate).toHaveBeenCalledWith(
			"revoke",
			{ organizationId: "org", projectId: "project", resourceId: "connection" },
			input,
		);
	});
	test("sanitizes provider failures and uncertain receipts instead of echoing secrets", async () => {
		mocks.operate.mockRejectedValue(new Error("dummy-private-secret"));
		const response = await app().request(request("private-profiles", base));
		expect(response.status).toBe(502);
		expect(await response.text()).toBe(
			'{"code":"PRIVATE_PROFILE_OPERATION_UNCERTAIN"}',
		);
		mocks.operate.mockResolvedValue({
			profileId: "profile",
			content: "dummy-private-secret",
		});
		const invalid = await app().request(request("private-profiles", base));
		expect(invalid.status).toBe(502);
		expect(await invalid.text()).not.toContain("dummy-private-secret");
	});
	test("per-lease stop retains connection and requires source-specific completed receipt", async () => {
		const stop = {
			leaseId: "lease",
			sandboxId: "sandbox",
			scopeHash: "a".repeat(64),
			stopped: true,
			descendantsStopped: true,
			profileRemoved: true,
			fenceInstalled: true,
			protectionKind: "root-owned-file",
		};
		mocks.operate.mockResolvedValue(stop);
		const response = await app().request(
			request("execution-leases/lease/stop", {
				organizationId: "org",
				confirmation: "project",
				sandboxConfirmation: "sandbox",
			}),
		);
		expect(response.status).toBe(200);
		expect(mocks.operate.mock.calls[0][0]).toBe("lease-stop");
		mocks.operate.mockResolvedValue({ ...stop, mountDetached: true });
		const invalid = await app().request(
			request("execution-leases/lease/stop", {
				organizationId: "org",
				confirmation: "project",
				sandboxConfirmation: "sandbox",
			}),
		);
		expect(invalid.status).toBe(502);
	});
	test("generates concrete OpenAPI schemas for every private operation", () => {
		const document = createPrivateProfileRoutes(
			mocks.operate,
		).getOpenAPIDocument({
			openapi: "3.0.0",
			info: { title: "fixture", version: "1" },
		});
		expect(Object.keys(document.paths ?? {})).toHaveLength(10);
	});
	test("hosted proof has no user-verified or arbitrary-command admission", async () => {
		for (const field of [
			{ verified: true },
			{ observations: { rootWatchdogExpired: true } },
			{ command: "untrusted" },
			{ files: base.files },
		]) {
			const response = await app().request(
				request("private-profile-proofs/proof/advance", {
					organizationId: "org",
					confirmation: "project",
					...field,
				}),
			);
			expect(response.status).toBe(400);
		}
		expect(mocks.operate).not.toHaveBeenCalled();
	});
}
describe(
	"generic private protected profile API contract",
	privateProfileApiTests,
);
