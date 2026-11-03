import { randomUUID } from "node:crypto";

import { executionRootTransportJournalSchema } from "@meetploy/sandbox-core/private-root-custody";

import type {
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
} from "@meetploy/sandbox-core";
/** PUBLIC SYNTHETIC custody metadata only; schema conformance is not original Root custody. */
export function syntheticRootCustody(
	parent: ExecutionAllocationRecord,
	row: ExecutionAttemptRecord,
	now: number,
) {
	const ready = row.journal.controllerReadyEvidence!,
		hash = "a".repeat(64),
		deadline = Math.min(now + 1000, parent.originalExecutionExpiresAt);
	return executionRootTransportJournalSchema.parse({
		schemaVersion: 1,
		intentId: randomUUID(),
		ownerBootId: randomUUID(),
		provider: row.provider,
		providerHandle: row.providerHandle,
		target: {
			organizationId: row.organizationId,
			projectId: row.projectId,
			allocationId: row.allocationId,
			attemptId: row.id,
			epoch: row.epoch,
			bootId: row.bootId,
			physicalSandboxId: row.physicalSandboxId,
			assignedScopeHash: row.assignedScopeHash,
			platformControllerSha256: row.binding.platformControllerSha256,
			rootBootId: ready.subject.rootBootId,
			controllerInstanceId: ready.subject.controllerInstanceId,
			originalExecutionExpiresAt: parent.originalExecutionExpiresAt,
		},
		controllerInstallRequestHash:
			row.journal.slots["controller-install"]!.requestHash,
		protectedBootstrapSha256: hash,
		initialIssuerHash: hash,
		recipientChallengeHash: hash,
		initialSourceProofHash: hash,
		initialSourceNotAfter: deadline,
		createdAt: now,
		deliveryExpiresAt: deadline,
		readExpiresAt: parent.originalExecutionExpiresAt,
		state: "observing",
	});
}
