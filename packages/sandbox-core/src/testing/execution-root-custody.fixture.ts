import { randomUUID } from "node:crypto";

import { executionRootTransportJournalSchema } from "@/execution-root-custody.js";

import type {
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
} from "@/execution-ledger.js";
/** PUBLIC SYNTHETIC custody metadata only, never actual observations/Source/Root grant. */
export function syntheticRootCustody(
	parent: ExecutionAllocationRecord,
	row: ExecutionAttemptRecord,
	now: number,
) {
	// Existing snapshot fixtures use a synthetic provider label; only these NEW custody guard tests model the frozen Boat-only transport.
	if (row.provider === "owned-fixture") {
		row.provider = "boat";
	}
	const ready = row.journal.controllerReadyEvidence!,
		hash = "a".repeat(64);
	const deadline = Math.min(now + 1000, parent.originalExecutionExpiresAt);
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
