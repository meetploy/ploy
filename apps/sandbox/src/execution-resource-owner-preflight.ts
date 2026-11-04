import { executionCanonicalHash } from "@meetploy/sandbox-core";
import {
	assertResourceOwnerCertificateIssuer,
	resourceOwnerCertificationSchema,
} from "@meetploy/sandbox-core/resource-owner";

import { executionLedgerStore as store } from "./execution-ledger-store.js";
import { readResourceOwnerCertification } from "./execution-resource-owner-certification.js";

import type { ExecutionLedgerScope } from "@meetploy/sandbox-core";
import type { ResourceOwnerCertification } from "@meetploy/sandbox-core/resource-owner";

function unavailable(): never {
	throw Error("EXECUTION_RESOURCE_OWNER_REVOKED");
}
/** Native observation before, never inside, a fresh Source proof. No caller observer or permission flag. */
export async function assertNativeResourceOwnerGrowth(
	scope: ExecutionLedgerScope,
	attemptId: string,
): Promise<ResourceOwnerCertification> {
	try {
		const readStored = () =>
			store.withAllocationLock(scope, async () => {
				const parent = await store.allocation(scope),
					attempt = await store.attempt(scope, attemptId);
				if (
					!parent ||
					!attempt ||
					parent.id !== scope.allocationId ||
					parent.organizationId !== scope.organizationId ||
					parent.projectId !== scope.projectId ||
					parent.currentAttemptId !== attemptId ||
					parent.status === "closed" ||
					!attempt.active ||
					attempt.id !== attemptId ||
					attempt.allocationId !== parent.id ||
					attempt.organizationId !== parent.organizationId ||
					attempt.projectId !== parent.projectId ||
					parent.originalExecutionExpiresAt <= Date.now()
				) {
					return unavailable();
				}
				const issuer = await store.issuer(
					parent.organizationId,
					parent.projectId,
					parent.issuerId,
				);
				if (!issuer) {
					return unavailable();
				}
				await store.assertResourceOwnerGrant({
					organizationId: parent.organizationId,
					projectId: parent.projectId,
					issuerId: parent.issuerId,
				});
				return { parent, attempt, issuer };
			});
		const before = await readStored();
		const certificate = resourceOwnerCertificationSchema.parse(
			await readResourceOwnerCertification({
				organizationId: before.parent.organizationId,
				projectId: before.parent.projectId,
			}),
		);
		assertResourceOwnerCertificateIssuer(before.issuer, certificate);
		const current = await readStored();
		if (
			executionCanonicalHash("native-owner-preflight-state", before) !==
				executionCanonicalHash("native-owner-preflight-state", current) ||
			certificate.observedAt > Date.now() ||
			Date.now() - certificate.observedAt >= 5000
		) {
			return unavailable();
		}
		assertResourceOwnerCertificateIssuer(current.issuer, certificate);
		return certificate;
	} catch {
		return unavailable();
	}
}
