import { beforeEach, describe, expect, it, vi } from "vitest";

import { resourceOwnerIssuerFixture } from "@meetploy/sandbox-core/testing/resource-owner";

import {
	executionGrowthLedgerStore,
	executionLedgerStore,
} from "./execution-ledger-store.js";

const mocks = vi.hoisted(() => ({ issuer: vi.fn(), facts: vi.fn() }));
vi.mock("@meetploy/db", () => ({
	db: { query: { trustedBackendIssuer: { findFirst: mocks.issuer } } },
	pool: {},
	relations: {},
	sql: vi.fn(),
	tables: {},
	SandboxStatus: { PROVISIONING: "provisioning" },
}));
vi.mock("./execution-request-signer-issuer.js", () => ({
	scopedRequestSignerForIssuer: vi.fn(() => ({})),
}));

vi.mock("@meetploy/db/resource-owner-scope", () => ({
	readResourceOwnerDatabaseSnapshot: mocks.facts,
}));
function currentGuardTests() {
	beforeEach(() => vi.resetAllMocks());
	it("uses actual current platform facts rather than an evergreen enrolled hash for growth", async () => {
		const f = resourceOwnerIssuerFixture();
		mocks.issuer.mockResolvedValue(f.issuer);
		mocks.facts.mockResolvedValue(f.facts);
		await expect(
			executionGrowthLedgerStore.issuer(
				f.grant.organizationId,
				f.grant.projectId,
				f.grant.backend.issuerId,
			),
		).resolves.toEqual(f.issuer);
		f.grant.status = "revoked";
		await expect(
			executionGrowthLedgerStore.issuer(
				f.grant.organizationId,
				f.grant.projectId,
				f.grant.backend.issuerId,
			),
		).rejects.toThrow("EXECUTION_RESOURCE_OWNER_REVOKED");
		// Authentication-only registry reads remain available for exact original read/stop/erase paths.
		await expect(
			executionLedgerStore.issuer(
				f.grant.organizationId,
				f.grant.projectId,
				f.grant.backend.issuerId,
			),
		).resolves.toEqual(f.issuer);
	});
	it.each(["role-ABA", "binding", "policy", "missing-grant"])(
		"blocks post-enrollment %s while preserving cleanup authentication",
		async (kind) => {
			const f = resourceOwnerIssuerFixture();
			mocks.issuer.mockResolvedValue(f.issuer);
			mocks.facts.mockResolvedValue(f.facts);
			if (kind === "role-ABA") {
				f.facts.membership.membershipUpdatedAt = "2026-11-04T00:00:00.001Z";
			}
			if (kind === "binding") {
				f.facts.resources.cacheBindings[0].cacheId = "PUBLIC-other-cache";
			}
			if (kind === "policy") {
				f.facts.policy.revision++;
			}
			if (kind === "missing-grant") {
				delete (f.facts.policy.provenance as any).executionResourceOwnerGrant;
			}
			await expect(
				executionLedgerStore.assertResourceOwnerGrant({
					organizationId: f.grant.organizationId,
					projectId: f.grant.projectId,
					issuerId: f.grant.backend.issuerId,
				}),
			).rejects.toThrow("EXECUTION_RESOURCE_OWNER_REVOKED");
			await expect(
				executionLedgerStore.issuer(
					f.grant.organizationId,
					f.grant.projectId,
					f.grant.backend.issuerId,
				),
			).resolves.toEqual(f.issuer);
		},
	);
}
describe("closed current resource-owner growth guard", currentGuardTests);
