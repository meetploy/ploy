import { beforeEach, describe, expect, it, vi } from "vitest";

import { resourceOwnerFixture } from "@meetploy/sandbox-core/testing/resource-owner";

import {
	approveResourceOwnerGrant,
	revokeResourceOwnerGrant,
} from "./execution-resource-owner-grants.js";

const mocks = vi.hoisted(() => ({
	session: vi.fn(),
	user: vi.fn(),
	browser: vi.fn(),
	manager: vi.fn(),
	connect: vi.fn(),
	read: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			session: { findFirst: mocks.session },
			user: { findFirst: mocks.user },
		},
	},
	pool: { connect: mocks.connect },
}));
vi.mock("../auth/config.js", () => ({
	apiAuth: { api: { getSession: mocks.browser } },
}));
vi.mock("../middleware/organization-role.js", () => ({
	assertOrganizationManager: mocks.manager,
}));
vi.mock("@meetploy/db/resource-owner-scope", () => ({
	readResourceOwnerDatabaseSnapshot: mocks.read,
}));
function grantFixture() {
	const { facts, grant } = resourceOwnerFixture();
	facts.policy.revision = 6;
	delete (facts.policy.provenance as any).executionResourceOwnerGrant;
	const state = {
		facts,
		writes: 0,
		memberAllowed: true,
		sessionAllowed: true,
		casAllowed: true,
		sql: [] as string[],
	};
	const client = {
		release: vi.fn(),
		query: vi.fn(async (sql: string, values: any[] = []) => {
			state.sql.push(sql);
			if (sql.startsWith("SELECT project_id")) {
				return {
					rowCount: 1,
					rows: [
						{
							project_id: facts.projectId,
							revision: facts.policy.revision,
							provenance: facts.policy.provenance,
						},
					],
				};
			}
			if (sql.startsWith("SELECT id FROM user_organization")) {
				return { rowCount: state.memberAllowed ? 1 : 0, rows: [] };
			}
			if (sql.startsWith("SELECT id FROM session")) {
				return { rowCount: state.sessionAllowed ? 1 : 0, rows: [] };
			}
			if (sql.startsWith("UPDATE sandbox_project_policy")) {
				if (!state.casAllowed) {
					return { rowCount: 0, rows: [] };
				}
				state.writes++;
				facts.policy.provenance = {
					...facts.policy.provenance,
					executionResourceOwnerGrant: JSON.parse(values[0]),
				};
				facts.policy.revision++;
				return { rowCount: 1, rows: [{ revision: facts.policy.revision }] };
			}
			return { rowCount: 0, rows: [] };
		}),
	};
	mocks.connect.mockResolvedValue(client);
	mocks.read.mockImplementation(async () => structuredClone(facts));
	mocks.session.mockResolvedValue({
		id: "PUBLIC-session",
		userId: grant.approvedBy.userId,
		expiresAt: new Date("2099-01-01T00:00:00Z"),
	});
	mocks.user.mockResolvedValue({ id: grant.approvedBy.userId });
	mocks.manager.mockResolvedValue({ id: grant.approvedBy.membershipId });
	mocks.browser.mockResolvedValue({
		user: { id: grant.approvedBy.userId },
		session: {
			id: "PUBLIC-session",
			expiresAt: new Date("2099-01-01T00:00:00Z"),
		},
	});
	const request = () =>
		new Request("https://platform.example.invalid/local/operator", {
			method: "POST",
			headers: { authorization: "Bearer PUBLIC-session-token" },
		});
	const input = {
		organizationId: grant.organizationId,
		projectId: grant.projectId,
		confirmation: grant.projectId,
		expectedPolicyRevision: 6,
		expectedGrantRevision: null as number | null,
		backend: grant.backend,
		native: {
			accountId: grant.native.accountId,
			organizationId: grant.native.organizationId,
		},
	};
	return { state, client, request, input };
}
function grantWriterTests() {
	beforeEach(() => vi.resetAllMocks());
	it("authenticates the actual session and locked manager then preserves unrelated provenance", async () => {
		const f = grantFixture();
		const result = await approveResourceOwnerGrant(f.request(), f.input);
		expect(mocks.session).toHaveBeenCalledWith({
			where: { token: "PUBLIC-session-token" },
		});
		expect(mocks.manager).toHaveBeenCalledWith("PUBLIC-manager", "PUBLIC-org");
		expect(result.approvedBy.membershipId).toBe("PUBLIC-member");
		expect(result.policyRevision).toBe(7);
		expect(result.revision).toBe(1);
		expect(f.state.facts.policy.provenance.unrelated).toBe("preserved");
		expect(
			f.state.sql.some(
				(sql) =>
					sql.includes("jsonb_set") && sql.includes("revision=revision+1"),
			),
		).toBe(true);
		expect(f.state.sql.at(-1)).toBe("COMMIT");
		expect(f.client.release).toHaveBeenCalledOnce();
	});
	it.each([
		"invalid-token",
		"demoted",
		"expired-session",
		"stale-policy",
		"stale-grant",
		"cross-resource-owner",
		"cas-lost",
		"forged-user",
	])("denies %s without a grant write", async (kind) => {
		const f = grantFixture();
		if (kind === "invalid-token") {
			mocks.session.mockResolvedValue(null);
		}
		if (kind === "demoted") {
			f.state.memberAllowed = false;
		}
		if (kind === "expired-session") {
			f.state.sessionAllowed = false;
		}
		if (kind === "stale-policy") {
			f.input.expectedPolicyRevision++;
		}
		if (kind === "stale-grant") {
			f.input.expectedGrantRevision = 1;
		}
		if (kind === "cross-resource-owner") {
			f.state.facts.resources.databaseBindings[0].ownerOrganizationId = "other";
		}
		if (kind === "cas-lost") {
			f.state.casAllowed = false;
		}
		const input =
			kind === "forged-user" ? { ...f.input, userId: "forged" } : f.input;
		await expect(approveResourceOwnerGrant(f.request(), input)).rejects.toThrow(
			"RESOURCE_OWNER_GRANT_DENIED",
		);
		expect(f.state.writes).toBe(0);
	});
	it("persists a revocation tombstone even if the deployment/provider is unavailable", async () => {
		const f = grantFixture();
		const granted = await approveResourceOwnerGrant(f.request(), f.input);
		mocks.read.mockReset().mockResolvedValue(null);
		const { backend: _backend, native: _native, ...scope } = f.input;
		const revoked = await revokeResourceOwnerGrant(f.request(), {
			...scope,
			expectedPolicyRevision: 7,
			expectedGrantRevision: granted.revision,
		});
		expect(revoked.status).toBe("revoked");
		expect(revoked.grantId).toBe(granted.grantId);
		expect(revoked.revision).toBe(2);
		expect(revoked.policyRevision).toBe(8);
		expect(mocks.read).not.toHaveBeenCalled();
		expect(f.state.facts.policy.provenance.unrelated).toBe("preserved");
		await expect(
			approveResourceOwnerGrant(f.request(), f.input),
		).rejects.toThrow("RESOURCE_OWNER_GRANT_DENIED");
	});
	it("rejects forged or cross-origin browser context instead of trusting supplied identity headers", async () => {
		const f = grantFixture();
		const request = new Request(
			"https://platform.example.invalid/local/operator",
			{
				method: "POST",
				headers: {
					origin: "https://attacker.invalid",
					"X-User-Id": "PUBLIC-manager",
				},
			},
		);
		await expect(approveResourceOwnerGrant(request, f.input)).rejects.toThrow(
			"RESOURCE_OWNER_GRANT_DENIED",
		);
		expect(mocks.browser).not.toHaveBeenCalled();
		expect(f.state.writes).toBe(0);
	});
}
describe(
	"closed authenticated resource-owner grant approve/revoke",
	grantWriterTests,
);
