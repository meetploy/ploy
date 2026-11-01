import { z } from "zod";

import {
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
} from "./execution-authority.js";
import {
	initialAdmissionSubjectSchema,
	recoveryAdmissionSubjectSchema,
} from "./execution-proof-contract.js";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Pure data contract only: a descriptor is authoritative ONLY after actual source FIRST CAS. */
export const executionInitialAdmissionDescriptorSchema = z
	.object({
		schemaVersion: z.literal(2),
		route: z.literal("private-execution-v2"),
		admissionRecordId: id,
		enrollment: z
			.object({
				organizationId: id,
				projectId: id,
				trustedBackendOwnerId: id,
				backendPrincipalId: id,
				backendDeploymentId: id,
				allocationIssuerId: id,
				delegationHash: hash,
				backendResponseSigner: z
					.object({
						role: z.literal("backend-response"),
						issuerId: id,
						keyId: id,
						issuerRevisionAtAdmission: revision,
						keyRevisionAtAdmission: revision,
						registryRevisionAtAdmission: revision,
					})
					.strict(),
			})
			.strict(),
		actor: z
			.object({
				tenantId: id,
				taskOwnerId: id,
				repositoryAuthorizationId: id,
				taskId: id,
				conversationId: id,
				logicalSandboxId: id,
				attemptId: id,
				epoch: z.literal(1),
				reservedBootId: id,
			})
			.strict(),
		original: z
			.object({
				storedLegacyCreateRequestHash: hash,
				executionExpiresAt: time,
				applicationRuntimeSha256: hash,
			})
			.strict(),
		funding: z
			.object({
				operation: z.literal("create"),
				tenantId: id,
				taskId: id,
				reservationId: id,
				storedLegacyBudgetRequestHash: hash,
				heldSandbox: z.literal(true),
				heldTurn: z.literal(true),
				dailyTurnDebit: z.literal(1),
			})
			.strict(),
		policy: z
			.object({
				configurationPolicyRevision: revision,
				policyPublicationHash: hash,
				runtimePin: z
					.object({ kind: z.literal("phantom-runtime"), sha256: hash })
					.strict(),
			})
			.strict(),
		parentContentRevision: revision,
	})
	.strict()
	.superRefine((value, context) => {
		if (
			value.funding.tenantId !== value.actor.tenantId ||
			value.funding.taskId !== value.actor.taskId ||
			value.enrollment.allocationIssuerId !==
				value.enrollment.backendResponseSigner.issuerId ||
			value.original.applicationRuntimeSha256 !== value.policy.runtimePin.sha256
		) {
			context.addIssue({
				code: "custom",
				message: "Initial descriptor source/policy/funding binding mismatch",
			});
		}
	});
export type ExecutionInitialAdmissionDescriptor = z.infer<
	typeof executionInitialAdmissionDescriptorSchema
>;

/** No reads, writes, enrollment, allocation or source authority is established by these hashes. */
export function deriveInitialExecutionAdmission(raw: unknown) {
	const descriptor = executionInitialAdmissionDescriptorSchema.parse(
		admissionInput(raw),
	);
	const originalAdmissionReceiptId = executionCanonicalHash(
		"initial-admission-receipt",
		descriptor,
	);
	const originalDeadlineReceiptId = executionCanonicalHash(
		"initial-deadline-receipt",
		{
			originalAdmissionReceiptId,
			executionExpiresAt: descriptor.original.executionExpiresAt,
		},
	);
	const originalFundingReceiptId = executionCanonicalHash(
		"initial-funding-receipt",
		{
			originalAdmissionReceiptId,
			funding: descriptor.funding,
			policy: descriptor.policy,
		},
	);
	const allocationId = executionCanonicalHash("execution-allocation-id", {
		allocationIssuerId: descriptor.enrollment.allocationIssuerId,
		originalAdmissionReceiptId,
	});
	const receipts = {
		originalAdmissionReceiptId,
		originalDeadlineReceiptId,
		originalFundingReceiptId,
	};
	const parentContentHash = executionCanonicalHash("execution-parent-content", {
		descriptor,
		receipts,
		allocationId,
	});
	const reservationIntentHash = executionCanonicalHash(
		"initial-reservation-intent",
		{
			allocationId,
			parentContentHash,
			parentContentRevision: descriptor.parentContentRevision,
			actor: descriptor.actor,
			original: descriptor.original,
			funding: descriptor.funding,
			receipts,
		},
	);
	const {
		backendResponseSigner: _signer,
		delegationHash: _delegation,
		backendDeploymentId: _deployment,
		...enrollment
	} = descriptor.enrollment;
	const {
		logicalSandboxId: _logical,
		reservedBootId,
		...actor
	} = descriptor.actor;
	const subject = initialAdmissionSubjectSchema.parse({
		...enrollment,
		...actor,
		allocationId,
		bootId: reservedBootId,
		reservationIntentHash,
		parentContentHash,
		parentContentRevision: descriptor.parentContentRevision,
		executionExpiresAt: descriptor.original.executionExpiresAt,
		contentHash: descriptor.original.storedLegacyCreateRequestHash,
		applicationRuntimeSha256: descriptor.original.applicationRuntimeSha256,
		reservationId: descriptor.funding.reservationId,
		...receipts,
	});
	return {
		descriptor,
		subject,
		receipts,
		allocationId,
		parentContentHash,
		reservationIntentHash,
	};
}

export const executionRecoveryAdmissionDescriptorSchema = z
	.object({
		schemaVersion: z.literal(2),
		initial: executionInitialAdmissionDescriptorSchema,
		resumeRecordId: id,
		storedLegacyResumeRequestHash: hash,
		committedRecoveryReceiptId: id,
		proposed: z
			.object({ attemptId: id, epoch: revision, reservedBootId: id })
			.strict(),
		predecessor: z
			.object({
				attemptId: id,
				epoch: revision,
				bootId: id,
				erasureReceiptId: id,
			})
			.strict(),
		funding: z
			.object({
				operation: z.literal("restore"),
				tenantId: id,
				taskId: id,
				reservationId: id,
				storedLegacyBudgetRequestHash: hash,
				heldSandbox: z.literal(true),
				heldTurn: z.literal(false),
				dailyTurnDebit: z.literal(0),
			})
			.strict(),
		backupBindingHash: hash,
		savedSessionIdHash: hash,
	})
	.strict()
	.superRefine((value, context) => {
		if (
			value.proposed.epoch !== value.predecessor.epoch + 1 ||
			value.proposed.attemptId === value.predecessor.attemptId ||
			value.proposed.reservedBootId === value.predecessor.bootId ||
			value.funding.tenantId !== value.initial.actor.tenantId ||
			value.funding.taskId !== value.initial.actor.taskId
		) {
			context.addIssue({
				code: "custom",
				message: "Recovery descriptor is not a fresh committed fenced actor",
			});
		}
	});
export type ExecutionRecoveryAdmissionDescriptor = z.infer<
	typeof executionRecoveryAdmissionDescriptorSchema
>;
export function deriveRecoveryExecutionAdmission(raw: unknown) {
	const descriptor = executionRecoveryAdmissionDescriptorSchema.parse(
		admissionInput(raw),
	);
	const initial = deriveInitialExecutionAdmission(descriptor.initial);
	const reservationIntentHash = executionCanonicalHash(
		"recovery-reservation-intent",
		{
			allocationId: initial.allocationId,
			parentContentHash: initial.parentContentHash,
			parentContentRevision: descriptor.initial.parentContentRevision,
			resumeRecordId: descriptor.resumeRecordId,
			storedLegacyResumeRequestHash: descriptor.storedLegacyResumeRequestHash,
			committedRecoveryReceiptId: descriptor.committedRecoveryReceiptId,
			proposed: descriptor.proposed,
			predecessor: descriptor.predecessor,
			funding: descriptor.funding,
			backupBindingHash: descriptor.backupBindingHash,
			savedSessionIdHash: descriptor.savedSessionIdHash,
		},
	);
	const {
		originalAdmissionReceiptId: _admission,
		originalDeadlineReceiptId: _deadline,
		originalFundingReceiptId: _funding,
		...parent
	} = initial.subject;
	const subject = recoveryAdmissionSubjectSchema.parse({
		...parent,
		reservationIntentHash,
		attemptId: descriptor.proposed.attemptId,
		epoch: descriptor.proposed.epoch,
		bootId: descriptor.proposed.reservedBootId,
		reservationId: descriptor.funding.reservationId,
		committedRecoveryReceiptId: descriptor.committedRecoveryReceiptId,
		predecessorAttemptId: descriptor.predecessor.attemptId,
		predecessorEpoch: descriptor.predecessor.epoch,
		predecessorBootId: descriptor.predecessor.bootId,
		predecessorErasureReceiptId: descriptor.predecessor.erasureReceiptId,
		backupBindingHash: descriptor.backupBindingHash,
		savedSessionIdHash: descriptor.savedSessionIdHash,
	});
	return {
		descriptor,
		subject,
		allocationId: initial.allocationId,
		parentContentHash: initial.parentContentHash,
		reservationIntentHash,
	};
}
function admissionInput(raw: unknown): unknown {
	const value = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	executionSignedBytes(value);
	return value;
}
