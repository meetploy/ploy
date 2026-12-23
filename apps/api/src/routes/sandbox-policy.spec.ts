import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { sandboxPolicyRoutes } from "./sandbox-policy.js";

import type { ServerTypes } from "@/vars.js";

interface Policy {
	projectId: string;
	organizationId: string;
	provider: string;
	sourceKind: string;
	image: string | null;
	templateName: string | null;
	templateSnapshotId: string | null;
	capabilityProfile: string;
	revision: number;
	disabledAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
	provenance?: Record<string, unknown> | null;
}
const state = vi.hoisted(() => ({
	user: true,
	project: vi.fn(),
	membership: vi.fn(),
	policy: vi.fn(),
	execute: vi.fn(),
	insert: vi.fn(),
	update: vi.fn(),
	row: null as Policy | null,
}));
vi.mock("@meetploy/db", async (original) => {
	const real = await original<Record<string, unknown>>();
	const tx = {
		query: {
			sandboxProjectPolicy: { findFirst: () => Promise.resolve(state.row) },
		},
		execute: state.execute,
		insert: () => ({
			values: (values: Partial<Policy>) => ({
				returning: async () => {
					state.insert(values);
					state.row = { ...baseline(), ...values };
					return [state.row];
				},
			}),
		}),
		update: () => ({
			set: (values: Partial<Policy>) => ({
				where: () => ({
					returning: async () => {
						state.update(values);
						state.row = { ...state.row!, ...values };
						return [state.row];
					},
				}),
			}),
		}),
	};
	return {
		...real,
		db: {
			query: {
				project: { findFirst: state.project },
				userOrganization: { findFirst: state.membership },
				sandboxProjectPolicy: { findFirst: state.policy },
			},
			transaction: async (fn: (value: typeof tx) => Promise<unknown>) =>
				await fn(tx),
		},
	};
});
const image = `ghcr.io/example/approved@sha256:${"a".repeat(64)}`;
function baseline(): Policy {
	return {
		projectId: "project",
		organizationId: "org",
		provider: "docker",
		sourceKind: "docker-image",
		image,
		templateName: null,
		templateSnapshotId: null,
		capabilityProfile: "isolated",
		revision: 1,
		disabledAt: null,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
}
const app = new Hono<ServerTypes>();
app.use("*", async (c, next) => {
	if (state.user) {
		c.set("user", {
			id: "user",
			name: "Test",
			email: "test@example.test",
			emailVerified: true,
			createdAt: new Date(),
			updatedAt: new Date(),
			image: null,
		});
	}
	await next();
});
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: "Internal error" }, 500),
);
app.route("/projects", sandboxPolicyRoutes);
beforeEach(() => {
	vi.clearAllMocks();
	state.user = true;
	state.row = null;
	state.project.mockResolvedValue({ id: "project", organizationId: "org" });
	state.membership.mockResolvedValue({
		role: "owner",
		organization: { status: "active" },
	});
	state.policy.mockImplementation(async () => state.row);
	state.execute.mockResolvedValue({ rows: [] });
});
async function request(method = "GET", body?: unknown) {
	return await app.request("/projects/project/sandbox-policy", {
		method,
		headers: { "content-type": "application/json" },
		...(body ? { body: JSON.stringify(body) } : {}),
	});
}
const input = {
	provider: "docker",
	image,
	capabilityProfile: "task-supervisor",
	confirmation: "project",
};

function policyApiTests() {
	test("authenticated owner can register digest and exact minimal profile without claiming verification", async () => {
		const response = await request("PUT", input);
		expect(response.status).toBe(200);
		expect((await response.json()).policy).toMatchObject({
			provider: "docker",
			sourceKind: "docker-image",
			image,
			capabilityProfile: "task-supervisor",
			capabilities: ["CHOWN", "SETUID", "SETGID", "KILL", "DAC_OVERRIDE"],
			verifiedImageIsolation: false,
			revision: 1,
		});
		expect(state.insert).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "project", organizationId: "org" }),
		);
	});
	test("minimal-supervisor reports only CHOWN, SETUID and SETGID", async () => {
		const response = await request("PUT", {
			...input,
			capabilityProfile: "minimal-supervisor",
		});
		expect(response.status).toBe(200);
		expect((await response.json()).policy).toMatchObject({
			capabilityProfile: "minimal-supervisor",
			capabilities: ["CHOWN", "SETUID", "SETGID"],
			verifiedImageIsolation: false,
		});
	});
	test.each(["GET", "PUT", "DELETE"])(
		"unauthenticated %s is denied",
		async (method) => {
			state.user = false;
			expect(
				(
					await request(
						method,
						method === "PUT"
							? input
							: method === "DELETE"
								? { projectId: "project", confirmation: "DELETE" }
								: undefined,
					)
				).status,
			).toBe(401);
			expect(state.insert).not.toHaveBeenCalled();
			expect(state.update).not.toHaveBeenCalled();
		},
	);
	test.each(["developer", "viewer"])(
		"role %s cannot read or mutate policy",
		async (role) => {
			state.membership.mockResolvedValue({
				role,
				organization: { status: "active" },
			});
			expect((await request()).status).toBe(403);
			expect((await request("PUT", input)).status).toBe(403);
			expect(state.insert).not.toHaveBeenCalled();
		},
	);
	test("nonmember cannot access another organization", async () => {
		state.membership.mockResolvedValue(undefined);
		expect((await request("PUT", input)).status).toBe(404);
		expect(state.insert).not.toHaveBeenCalled();
	});
	test("deleted/missing project never admits policy", async () => {
		state.project.mockResolvedValue(undefined);
		expect((await request("PUT", input)).status).toBe(404);
		expect(state.insert).not.toHaveBeenCalled();
	});
	test.each([
		{ ...input, image: "runtime:latest" },
		{ ...input, capabilityProfile: "SYS_ADMIN" },
		{ ...input, provider: "boat" },
		{ ...input, organizationId: "attacker" },
		{ ...input, verifiedImageIsolation: true },
		{ ...input, confirmation: "other" },
	])("rejects invalid/forged recipe metadata", async (body) => {
		expect((await request("PUT", body)).status).toBe(400);
		expect(state.insert).not.toHaveBeenCalled();
	});
	test("idempotent replay does not revoke an unchanged live policy generation", async () => {
		state.row = {
			...baseline(),
			capabilityProfile: "task-supervisor",
			revision: 3,
		};
		expect((await request("PUT", input)).status).toBe(200);
		expect(state.update).not.toHaveBeenCalled();
		expect(state.row.revision).toBe(3);
	});
	test("confirmed changes advance generation and clear stale native provenance", async () => {
		state.row = { ...baseline(), revision: 3 };
		expect((await request("PUT", input)).status).toBe(200);
		expect(state.update).toHaveBeenCalledWith(
			expect.objectContaining({
				revision: 4,
				templateSnapshotId: null,
				provenance: null,
			}),
		);
	});
	test("ownership drift cannot rebind another org's approved recipe", async () => {
		state.row = { ...baseline(), organizationId: "old-org" };
		expect((await request()).status).toBe(409);
		expect((await request("PUT", input)).status).toBe(409);
		expect(state.update).not.toHaveBeenCalled();
	});
	test("delete disables persistently and is idempotent, not a stock fallback", async () => {
		state.row = baseline();
		expect(
			(
				await request("DELETE", {
					projectId: "project",
					confirmation: "DELETE",
				})
			).status,
		).toBe(200);
		expect(state.row.disabledAt).toBeInstanceOf(Date);
		expect(state.row.revision).toBe(2);
		state.update.mockClear();
		expect(
			(
				await request("DELETE", {
					projectId: "project",
					confirmation: "DELETE",
				})
			).status,
		).toBe(200);
		expect(state.update).not.toHaveBeenCalled();
	});
	test("delete requires explicit target confirmation", async () => {
		state.row = baseline();
		expect(
			(await request("DELETE", { projectId: "other", confirmation: "DELETE" }))
				.status,
		).toBe(400);
		expect(state.update).not.toHaveBeenCalled();
	});
	test("native recipe is represented as Boat, never a fictional imported Docker image", async () => {
		state.row = {
			...baseline(),
			provider: "boat",
			sourceKind: "boat-setup",
			image: null,
			templateName: "owned-template",
			templateSnapshotId: "snapshot",
		};
		const response = await request();
		expect(response.status).toBe(200);
		expect((await response.json()).policy).toMatchObject({
			provider: "boat",
			sourceKind: "boat-setup",
			image: null,
			templateSnapshotId: "snapshot",
			capabilities: [],
			verifiedImageIsolation: false,
		});
	});
	test("ordinary policy JSON cannot forge approval as a different still-active owner", async () => {
		const original = {
			version: 1,
			grantId: "PUBLIC-grant",
			revision: 7,
			status: "revoked",
			policyRevision: 3,
			approvedBy: {
				userId: "PUBLIC-demoted",
				membershipId: "PUBLIC-old-member",
			},
		};
		state.row = {
			...baseline(),
			revision: 3,
			provenance: { executionResourceOwnerGrant: original },
		};
		const response = await request("PUT", {
			...input,
			provenance: {
				executionResourceOwnerGrant: {
					...original,
					revision: 8,
					status: "active",
					approvedBy: {
						userId: "PUBLIC-other-owner",
						membershipId: "PUBLIC-other-member",
					},
				},
			},
		});
		expect(response.status).toBe(400);
		expect(state.update).not.toHaveBeenCalled();
		expect(state.row.provenance?.executionResourceOwnerGrant).toEqual(original);
	});
	test.each(["active", "revoked"])(
		"ordinary policy replacement preserves the server %s grant without reapproval",
		async (status) => {
			const original = {
				version: 1,
				grantId: "PUBLIC-grant",
				revision: 7,
				status,
				policyRevision: 3,
				approvedBy: {
					userId: "PUBLIC-original-owner",
					membershipId: "PUBLIC-original-member",
				},
			};
			state.row = {
				...baseline(),
				revision: 3,
				provenance: {
					executionResourceOwnerGrant: original,
					staleNativeMetadata: true,
				},
			};
			expect((await request("PUT", input)).status).toBe(200);
			expect(state.row.revision).toBe(4);
			expect(state.row.provenance).toEqual({
				executionResourceOwnerGrant: original,
			});
			expect(
				(state.row.provenance?.executionResourceOwnerGrant as typeof original)
					.policyRevision,
			).toBe(3);
		},
	);
}

describe("project sandbox policy API", policyApiTests);

function nativePolicy(
	executionLimits: unknown = { machineType: "small", ttlSeconds: 600 },
): Policy {
	return {
		...baseline(),
		provider: "boat",
		sourceKind: "boat-setup",
		image: null,
		templateName: "owned-template",
		templateSnapshotId: "snapshot",
		revision: 7,
		provenance: { operationId: "operation", executionLimits },
	};
}
async function setLimits(body: unknown) {
	return await app.request(
		"/projects/project/sandbox-policy/execution-limits",
		{
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		},
	);
}
const setTtl = setLimits;
const ttlInput = { ttlSeconds: 1800, confirmation: "project" };

function approvedTtlTests() {
	test("existing native policies report the unchanged 600s default", async () => {
		state.row = nativePolicy();
		const response = await request();
		expect((await response.json()).policy).toMatchObject({
			executionLimits: { machineType: "small", ttlSeconds: 600 },
			revision: 7,
		});
		expect(state.update).not.toHaveBeenCalled();
	});
	test("Docker policies have no native execution limits", async () => {
		state.row = baseline();
		expect((await (await request()).json()).policy.executionLimits).toBeNull();
	});
	test.each(["owner", "admin"])(
		"%s can raise the approved TTL; the generation advances and other provenance is kept",
		async (role) => {
			state.membership.mockResolvedValue({
				role,
				organization: { status: "active" },
			});
			state.row = nativePolicy();
			const response = await setTtl(ttlInput);
			expect(response.status).toBe(200);
			expect((await response.json()).policy).toMatchObject({
				executionLimits: { machineType: "small", ttlSeconds: 1800 },
				revision: 8,
				verifiedImageIsolation: false,
			});
			expect(state.row.provenance).toEqual({
				operationId: "operation",
				executionLimits: { machineType: "small", ttlSeconds: 1800 },
			});
		},
	);
	test("the upper bound 3600s is accepted", async () => {
		state.row = nativePolicy();
		expect((await setTtl({ ...ttlInput, ttlSeconds: 3600 })).status).toBe(200);
		expect(state.row.provenance?.executionLimits).toEqual({
			machineType: "small",
			ttlSeconds: 3600,
		});
	});
	test("an unchanged TTL is idempotent", async () => {
		state.row = nativePolicy({ machineType: "small", ttlSeconds: 1800 });
		expect((await setTtl(ttlInput)).status).toBe(200);
		expect(state.update).not.toHaveBeenCalled();
		expect(state.row.revision).toBe(7);
	});
	test.each([
		{ ...ttlInput, ttlSeconds: 3601 },
		{ ...ttlInput, ttlSeconds: 86400 },
		{ ...ttlInput, ttlSeconds: 0 },
		{ ...ttlInput, ttlSeconds: 1.5 },
		{ ...ttlInput, ttlSeconds: "1800" },
		{ ...ttlInput, confirmation: "other" },
		{ ...ttlInput, machineType: "large" },
		{ confirmation: "project" },
	])("rejects out-of-bound or unconfirmed TTL %j", async (body) => {
		state.row = nativePolicy();
		expect((await setTtl(body)).status).toBe(400);
		expect(state.update).not.toHaveBeenCalled();
	});
	test.each(["developer", "viewer"])(
		"role %s cannot raise the approved TTL",
		async (role) => {
			state.membership.mockResolvedValue({
				role,
				organization: { status: "active" },
			});
			state.row = nativePolicy();
			expect((await setTtl(ttlInput)).status).toBe(403);
			expect(state.update).not.toHaveBeenCalled();
		},
	);
	test("unauthenticated and nonmember callers cannot raise it", async () => {
		state.row = nativePolicy();
		state.membership.mockResolvedValue(undefined);
		expect((await setTtl(ttlInput)).status).toBe(404);
		state.user = false;
		expect((await setTtl(ttlInput)).status).toBe(401);
		expect(state.update).not.toHaveBeenCalled();
	});
	test.each([
		["no policy", null],
		["a Docker policy", baseline()],
		["a disabled native policy", { ...nativePolicy(), disabledAt: new Date() }],
		["invalid stored bounds", nativePolicy({ machineType: "large" })],
		["another organization", { ...nativePolicy(), organizationId: "old-org" }],
	])("refuses %s", async (_label, row) => {
		state.row = row;
		expect([404, 409]).toContain((await setTtl(ttlInput)).status);
		expect(state.update).not.toHaveBeenCalled();
	});
}

describe("per-project approved native Boat TTL", approvedTtlTests);

const typeInput = { machineType: "default", confirmation: "project" };
function approvedMachineTypeTests() {
	test.each(["owner", "admin"])(
		"%s can approve the bigger type; TTL and other provenance are kept and the generation advances",
		async (role) => {
			state.membership.mockResolvedValue({
				role,
				organization: { status: "active" },
			});
			state.row = nativePolicy({ machineType: "small", ttlSeconds: 1800 });
			const response = await setLimits(typeInput);
			expect(response.status).toBe(200);
			expect((await response.json()).policy).toMatchObject({
				executionLimits: { machineType: "default", ttlSeconds: 1800 },
				revision: 8,
			});
			expect(state.row.provenance).toEqual({
				operationId: "operation",
				executionLimits: { machineType: "default", ttlSeconds: 1800 },
			});
		},
	);
	test("TTL and machine type can change in one generation", async () => {
		state.row = nativePolicy();
		const response = await setLimits({ ...ttlInput, ...typeInput });
		expect((await response.json()).policy).toMatchObject({
			executionLimits: { machineType: "default", ttlSeconds: 1800 },
			revision: 8,
		});
	});
	test("changing only the TTL keeps an approved bigger type", async () => {
		state.row = nativePolicy({ machineType: "default", ttlSeconds: 600 });
		expect((await setLimits(ttlInput)).status).toBe(200);
		expect(state.row.provenance?.executionLimits).toEqual({
			machineType: "default",
			ttlSeconds: 1800,
		});
	});
	test("the type can be lowered back to small", async () => {
		state.row = nativePolicy({ machineType: "default", ttlSeconds: 600 });
		expect(
			(await setLimits({ ...typeInput, machineType: "small" })).status,
		).toBe(200);
		expect(state.row.provenance?.executionLimits).toEqual({
			machineType: "small",
			ttlSeconds: 600,
		});
	});
	test("an unchanged type is idempotent", async () => {
		state.row = nativePolicy({ machineType: "default", ttlSeconds: 600 });
		expect((await setLimits(typeInput)).status).toBe(200);
		expect(state.update).not.toHaveBeenCalled();
		expect(state.row.revision).toBe(7);
	});
	test.each([
		{ ...typeInput, machineType: "large" },
		{ ...typeInput, machineType: "xlarge" },
		{ ...typeInput, machineType: "" },
		{ ...typeInput, machineType: null },
		{ ...typeInput, confirmation: "other" },
		{ ...typeInput, ttlSeconds: 3601 },
	])("rejects an unapprovable or unconfirmed type %j", async (body) => {
		state.row = nativePolicy();
		expect((await setLimits(body)).status).toBe(400);
		expect(state.update).not.toHaveBeenCalled();
	});
	test.each(["developer", "viewer"])(
		"role %s cannot approve a bigger type",
		async (role) => {
			state.membership.mockResolvedValue({
				role,
				organization: { status: "active" },
			});
			state.row = nativePolicy();
			expect((await setLimits(typeInput)).status).toBe(403);
			expect(state.update).not.toHaveBeenCalled();
		},
	);
	test.each([
		["no policy", null],
		["a Docker policy", baseline()],
		["a disabled native policy", { ...nativePolicy(), disabledAt: new Date() }],
		["invalid stored bounds", nativePolicy({ machineType: "large" })],
		["another organization", { ...nativePolicy(), organizationId: "old-org" }],
	])("refuses %s", async (_label, row) => {
		state.row = row;
		expect([404, 409]).toContain((await setLimits(typeInput)).status);
		expect(state.update).not.toHaveBeenCalled();
	});
}

describe(
	"per-project approved native Boat machine type",
	approvedMachineTypeTests,
);
