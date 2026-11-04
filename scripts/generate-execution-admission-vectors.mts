import { writeFileSync } from "node:fs";

import {
	deriveInitialExecutionAdmission,
	deriveRecoveryExecutionAdmission,
} from "../packages/sandbox-core/src/execution-admission.js";

const hash = "a".repeat(64);
const initialDescriptor = {
	schemaVersion: 2,
	route: "private-execution-v2",
	admissionRecordId: "SYNTHETIC-FIRST-private-record",
	enrollment: {
		organizationId: "fixture-org",
		projectId: "fixture-project",
		trustedBackendOwnerId: "fixture-operator",
		backendPrincipalId: "fixture-backend",
		backendDeploymentId: "fixture-deployment",
		allocationIssuerId: "fixture-issuer",
		delegationHash: hash,
		backendResponseSigner: {
			role: "backend-response",
			issuerId: "fixture-issuer",
			keyId: "fixture-response-key",
			issuerRevisionAtAdmission: 2,
			keyRevisionAtAdmission: 3,
			registryRevisionAtAdmission: 4,
		},
	},
	actor: {
		tenantId: "fixture-tenant",
		taskOwnerId: "fixture-actual-owner",
		repositoryAuthorizationId: "fixture-actual-repository-authorization",
		taskId: "fixture-task",
		conversationId: "fixture-conversation",
		logicalSandboxId: "phantom-fixture-task",
		attemptId: "fixture-first-attempt",
		epoch: 1,
		reservedBootId: "fixture-PRIVATE-reserved-boot",
	},
	original: {
		storedLegacyCreateRequestHash: hash,
		executionExpiresAt: 100000,
		applicationRuntimeSha256: hash,
	},
	funding: {
		operation: "create",
		tenantId: "fixture-tenant",
		taskId: "fixture-task",
		reservationId: "fixture-COMMITTED-create-reservation",
		storedLegacyBudgetRequestHash: "b".repeat(64),
		heldSandbox: true,
		heldTurn: true,
		dailyTurnDebit: 1,
	},
	policy: {
		configurationPolicyRevision: 7,
		policyPublicationHash: hash,
		runtimePin: { kind: "phantom-runtime", sha256: hash },
	},
	parentContentRevision: 1,
};
const initial = deriveInitialExecutionAdmission(initialDescriptor);
const recoveryDescriptor = {
	schemaVersion: 2,
	initial: initialDescriptor,
	resumeRecordId: "fixture-COMMITTED-resume-record",
	storedLegacyResumeRequestHash: "c".repeat(64),
	committedRecoveryReceiptId: "fixture-COMMITTED-recovery-receipt",
	proposed: {
		attemptId: "fixture-new-attempt",
		epoch: 2,
		reservedBootId: "fixture-new-PRIVATE-reserved-boot",
	},
	predecessor: {
		attemptId: "fixture-first-attempt",
		epoch: 1,
		bootId: "fixture-PRIVATE-reserved-boot",
		erasureReceiptId: "fixture-POSITIVE-erasure",
	},
	funding: {
		operation: "restore",
		tenantId: "fixture-tenant",
		taskId: "fixture-task",
		reservationId: "fixture-COMMITTED-restore-reservation",
		storedLegacyBudgetRequestHash: "d".repeat(64),
		heldSandbox: true,
		heldTurn: false,
		dailyTurnDebit: 0,
	},
	backupBindingHash: "e".repeat(64),
	savedSessionIdHash: "f".repeat(64),
};
const recovery = deriveRecoveryExecutionAdmission(recoveryDescriptor);
if (
	recovery.allocationId !== initial.allocationId ||
	recovery.parentContentHash !== initial.parentContentHash ||
	recovery.subject.executionExpiresAt !== initial.subject.executionExpiresAt
)
	throw new Error("Original allocation/deadline changed");
const vector = {
	kind: "SYNTHETIC-PURE-DERIVATION-VECTORS-NOT-SOURCE-AUTHORITY",
	version: 2,
	initial: { input: initialDescriptor, expected: initial },
	recovery: { input: recoveryDescriptor, expected: recovery },
	producerRequirements: [
		"actual-source-FIRST-CAS-before-any-registerInitial",
		"current-operator-enrollment-runtime-pin",
		"actual-committed-reservation-and-repository-authorization",
		"private-reserved-boot-not-publicTask.bootId",
		"reader-must-not-create-or-promote-descriptor",
		"all-missing-facts-deny",
	],
};
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-admission.vectors.json",
		import.meta.url,
	),
	JSON.stringify(vector, null, "\t") + "\n",
);
console.log(
	"Public pure admission derivation vectors generated; no source facts or authority records created",
);
