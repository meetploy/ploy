import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	makeResourceOwnerCertification,
	resourceOwnerProjectionFromFacts,
} from "@meetploy/sandbox-core/resource-owner";
import { resourceOwnerIssuerFixture } from "@meetploy/sandbox-core/testing/resource-owner";

import { assertNativeResourceOwnerGrowth } from "./execution-resource-owner-preflight.js";

const mocks = vi.hoisted(() => ({
	allocation: vi.fn(),
	attempt: vi.fn(),
	issuer: vi.fn(),
	grant: vi.fn(),
	certificate: vi.fn(),
}));
vi.mock("./execution-ledger-store.js", () => ({
	executionLedgerStore: {
		withAllocationLock: async (_scope: unknown, run: () => Promise<unknown>) =>
			await run(),
		allocation: mocks.allocation,
		attempt: mocks.attempt,
		issuer: mocks.issuer,
		assertResourceOwnerGrant: mocks.grant,
	},
}));
vi.mock("./execution-resource-owner-certification.js", () => ({
	readResourceOwnerCertification: mocks.certificate,
}));
function setupNativePreflight() {
	vi.resetAllMocks();
	const f = resourceOwnerIssuerFixture();
	const scope = {
		organizationId: f.grant.organizationId,
		projectId: f.grant.projectId,
		allocationId: "PUBLIC-allocation",
	};
	const parent = {
		id: scope.allocationId,
		organizationId: scope.organizationId,
		projectId: scope.projectId,
		currentAttemptId: "PUBLIC-attempt",
		issuerId: f.issuer.id,
		status: "open",
		originalExecutionExpiresAt: Date.now() + 60000,
		casRevision: 1,
	};
	mocks.allocation.mockResolvedValue(parent);
	mocks.attempt.mockResolvedValue({
		id: parent.currentAttemptId,
		allocationId: parent.id,
		organizationId: parent.organizationId,
		projectId: parent.projectId,
		active: true,
		casRevision: 1,
	});
	mocks.issuer.mockResolvedValue(f.issuer);
	mocks.grant.mockResolvedValue(undefined);
	const certificate = makeResourceOwnerCertification(
		resourceOwnerProjectionFromFacts(f.facts, f.grant),
		Date.now(),
	);
	mocks.certificate.mockResolvedValue(certificate);
	return { f, scope, parent, certificate };
}
function nativePreflightTests() {
	beforeEach(() => vi.resetAllMocks());
	it("derives native selectors from actual stored scope and checks the full certificate/current issuer twice", async () => {
		const f = setupNativePreflight();
		await expect(
			assertNativeResourceOwnerGrowth(f.scope, f.parent.currentAttemptId),
		).resolves.toEqual(f.certificate);
		expect(mocks.certificate).toHaveBeenCalledWith({
			organizationId: f.parent.organizationId,
			projectId: f.parent.projectId,
		});
		expect(mocks.grant).toHaveBeenCalledTimes(2);
		expect(mocks.issuer).toHaveBeenCalledTimes(2);
	});
	it.each([
		"missing-allocation",
		"other-scope",
		"other-attempt",
		"expired",
		"revoked-grant",
	])("does not issue native metadata queries for %s", async (kind) => {
		const f = setupNativePreflight();
		if (kind === "missing-allocation") {
			mocks.allocation.mockResolvedValue(null);
		}
		if (kind === "other-scope") {
			mocks.allocation.mockResolvedValue({
				...f.parent,
				organizationId: "PUBLIC-other",
			});
		}
		if (kind === "other-attempt") {
			mocks.allocation.mockResolvedValue({
				...f.parent,
				currentAttemptId: "PUBLIC-other",
			});
		}
		if (kind === "expired") {
			mocks.allocation.mockResolvedValue({
				...f.parent,
				originalExecutionExpiresAt: Date.now() - 1,
			});
		}
		if (kind === "revoked-grant") {
			mocks.grant.mockRejectedValue(Error("PUBLIC-revoked"));
		}
		await expect(
			assertNativeResourceOwnerGrowth(f.scope, f.parent.currentAttemptId),
		).rejects.toThrow("EXECUTION_RESOURCE_OWNER_REVOKED");
		expect(mocks.certificate).not.toHaveBeenCalled();
	});
	it.each([
		"certificate-scope",
		"certificate-signer",
		"late-certificate",
		"state-drift",
		"issuer-drift",
	])(
		"rejects %s before any downstream Source proof or runtime dispatch",
		async (kind) => {
			const f = setupNativePreflight();
			if (kind === "certificate-scope") {
				f.certificate.scope.projectId = "PUBLIC-other";
			}
			if (kind === "certificate-signer") {
				f.certificate.backendPublicKeySha256 = "b".repeat(64);
			}
			if (kind === "late-certificate") {
				f.certificate.observedAt -= 5000;
			}
			if (kind === "state-drift") {
				mocks.allocation
					.mockResolvedValueOnce(f.parent)
					.mockResolvedValueOnce({ ...f.parent, casRevision: 2 });
			}
			if (kind === "issuer-drift") {
				mocks.issuer
					.mockResolvedValueOnce(f.f.issuer)
					.mockResolvedValueOnce({ ...f.f.issuer, status: "revoked" });
			}
			await expect(
				assertNativeResourceOwnerGrowth(f.scope, f.parent.currentAttemptId),
			).rejects.toThrow("EXECUTION_RESOURCE_OWNER_REVOKED");
		},
	);
}
describe("closed native resource-owner growth preflight", nativePreflightTests);
