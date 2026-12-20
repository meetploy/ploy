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
