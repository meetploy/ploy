import { createHash } from "node:crypto";

import { z } from "zod";

import {
	executionRecoveryAdmissionDescriptorSchema,
	deriveRecoveryExecutionAdmission,
} from "./execution-admission.js";
import {
	ExecutionAuthorityError,
	executionSignedBytes,
	parseExecutionJson,
} from "./execution-authority.js";
import { recoveryAdmissionSubjectSchema } from "./execution-proof-contract.js";

export const EXECUTION_WORKSPACE_RECOVERY_RESERVATION_DOMAIN =
	"ploy-execution:workspace-recovery-reservation-intent:v3";
export const executionWorkspaceRecoveryAdmissionDescriptorSchema = z
	.object({
		...executionRecoveryAdmissionDescriptorSchema.shape,
		schemaVersion: z.literal(3),
		workspaceContentHash: z.string().regex(/^[a-f0-9]{64}$/),
	})
	.strict()
	.superRefine((value, context) => {
		const { workspaceContentHash: _workspace, ...legacy } = value;
		if (
			!executionRecoveryAdmissionDescriptorSchema.safeParse({
				...legacy,
				schemaVersion: 2,
			}).success
		) {
			context.addIssue({
				code: "custom",
				message: "Invalid workspace recovery actor, funding or predecessor",
			});
		}
	});
export type ExecutionWorkspaceRecoveryAdmissionDescriptor = z.infer<
	typeof executionWorkspaceRecoveryAdmissionDescriptorSchema
>;
function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_WORKSPACE_ADMISSION_INVALID");
}
/** Pure V3 metadata derivation only. It does NOT attest an archive, admit/allocate, mutate a journal or grant an effect. V2 stays byte-for-byte unchanged. */
export function deriveWorkspaceRecoveryExecutionAdmission(raw: unknown) {
	try {
		const value = typeof raw === "string" ? parseExecutionJson(raw) : raw;
		executionSignedBytes(value);
		const descriptor =
			executionWorkspaceRecoveryAdmissionDescriptorSchema.parse(value);
		const { workspaceContentHash, ...legacy } = descriptor;
		const original = deriveRecoveryExecutionAdmission({
			...legacy,
			schemaVersion: 2,
		});
		const reservationIntentHash = createHash("sha256")
			.update(
				executionSignedBytes({
					domain: EXECUTION_WORKSPACE_RECOVERY_RESERVATION_DOMAIN,
					value: {
						allocationId: original.allocationId,
						parentContentHash: original.parentContentHash,
						parentContentRevision: descriptor.initial.parentContentRevision,
						resumeRecordId: descriptor.resumeRecordId,
						storedLegacyResumeRequestHash:
							descriptor.storedLegacyResumeRequestHash,
						committedRecoveryReceiptId: descriptor.committedRecoveryReceiptId,
						proposed: descriptor.proposed,
						predecessor: descriptor.predecessor,
						funding: descriptor.funding,
						backupBindingHash: descriptor.backupBindingHash,
						savedSessionIdHash: descriptor.savedSessionIdHash,
						workspaceContentHash,
					},
				}),
			)
			.digest("hex");
		const subject = recoveryAdmissionSubjectSchema.parse({
			...original.subject,
			reservationIntentHash,
			contentHash: workspaceContentHash,
		});
		return {
			descriptor,
			subject,
			allocationId: original.allocationId,
			parentContentHash: original.parentContentHash,
			reservationIntentHash,
		};
	} catch {
		return invalid();
	}
}
export function verifyWorkspaceRecoveryAdmissionSubject(
	rawDescriptor: unknown,
	rawSubject: unknown,
) {
	const derived = deriveWorkspaceRecoveryExecutionAdmission(rawDescriptor);
	try {
		const input =
			typeof rawSubject === "string"
				? parseExecutionJson(rawSubject)
				: rawSubject;
		executionSignedBytes(input);
		const subject = recoveryAdmissionSubjectSchema.parse(input);
		if (
			!executionSignedBytes(subject).equals(
				executionSignedBytes(derived.subject),
			)
		) {
			throw new ExecutionAuthorityError("EXECUTION_WORKSPACE_BINDING_MISMATCH");
		}
		return derived;
	} catch {
		throw new ExecutionAuthorityError("EXECUTION_WORKSPACE_BINDING_MISMATCH");
	}
}
