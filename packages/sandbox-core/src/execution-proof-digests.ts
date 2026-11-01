import { z } from "zod";

import { executionCanonicalHash } from "./execution-authority.js";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const counter = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = counter.min(1);

/** Redacted, immutable projection. Never pass a token, whole task, event or private journal. */
export const executionAckActorSchema = z
	.object({
		tenantId: id,
		taskId: id,
		attemptId: id,
		epoch: positive,
		bootId: id,
		conversationId: id,
		savedSessionIdHash: digest,
	})
	.strict();

export const executionRunnerClaimProjectionSchema = z
	.object({
		actor: executionAckActorSchema,
		claimReceiptId: id,
		executionExpiresAt: counter,
		acceptedAt: counter,
	})
	.strict();
export const executionOrderedProducerAckProjectionSchema = z
	.object({
		actor: executionAckActorSchema,
		producerSeq: counter,
		lastAcceptedEventDigest: digest.nullable(),
	})
	.strict()
	.refine(
		(value) =>
			(value.producerSeq === 0) === (value.lastAcceptedEventDigest === null),
		{ message: "Producer sequence and accepted event digest differ" },
	);
export const executionRecoveryReceiptProjectionSchema = z
	.object({
		actor: executionAckActorSchema,
		requestId: id,
		storedLegacyRequestHash: digest,
		generation: id,
		reservationId: id,
		backupBindingHash: digest,
		predecessor: z
			.object({
				attemptId: id,
				epoch: positive,
				bootId: id,
				erasureReceiptId: id,
			})
			.strict(),
		originalExecutionExpiresAt: counter,
	})
	.strict()
	.refine(
		(value) =>
			value.actor.epoch === value.predecessor.epoch + 1 &&
			value.actor.attemptId !== value.predecessor.attemptId &&
			value.actor.bootId !== value.predecessor.bootId,
		{ message: "Recovery target is not a fresh fenced actor" },
	);
export const executionRecoveryReadyAckProjectionSchema = z
	.object({
		actor: executionAckActorSchema,
		readyAckReceiptId: id,
		runnerClaimHash: digest,
		orderedProducerAckHash: digest,
		durableRecoveryReceiptHash: digest,
		loadedSessionIdHash: digest,
		rawAckAt: counter,
	})
	.strict()
	.refine(
		(value) => value.loadedSessionIdHash === value.actor.savedSessionIdHash,
		{ message: "Loaded ACP session differs" },
	);

/** Stable old -> restored session digest. Actor/scope binding lives in the surrounding proof. */
export function executionSavedSessionIdHash(sessionId: string): string {
	const value = z
		.string()
		.min(1)
		.max(1024)
		.refine((text) => !text.includes("\0"))
		.parse(sessionId);
	return executionCanonicalHash("saved-session", { sessionId: value });
}
export function executionRunnerClaimHash(value: unknown): string {
	return executionCanonicalHash(
		"runner-claim",
		executionRunnerClaimProjectionSchema.parse(value),
	);
}
export function executionOrderedProducerAckHash(value: unknown): string {
	return executionCanonicalHash(
		"ordered-producer-ack",
		executionOrderedProducerAckProjectionSchema.parse(value),
	);
}
export function executionRecoveryReceiptHash(value: unknown): string {
	return executionCanonicalHash(
		"durable-recovery-receipt",
		executionRecoveryReceiptProjectionSchema.parse(value),
	);
}
export function executionRecoveryReadyAckHash(value: unknown): string {
	return executionCanonicalHash(
		"recovery-ready-ack",
		executionRecoveryReadyAckProjectionSchema.parse(value),
	);
}

/** PRIVATE runner/controller response; raw HMAC ACK alone never publishes restored/ready. */
export const executionRawReadyAckSchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("runner-ready-ack"),
		status: z.literal("pending-publication"),
		runnerClaim: executionRunnerClaimProjectionSchema,
		orderedProducerAck: executionOrderedProducerAckProjectionSchema,
		durableRecoveryReceipt: executionRecoveryReceiptProjectionSchema,
		recoveryReadyAck: executionRecoveryReadyAckProjectionSchema,
		digests: z
			.object({
				savedSessionIdHash: digest,
				runnerClaimHash: digest,
				orderedProducerAckHash: digest,
				durableRecoveryReceiptHash: digest,
				recoveryReadyAckHash: digest,
			})
			.strict(),
	})
	.strict()
	.superRefine((value, context) => {
		const actorHash = executionCanonicalHash(
			"ready-ack-actor",
			value.runnerClaim.actor,
		);
		const actors = [
			value.orderedProducerAck.actor,
			value.durableRecoveryReceipt.actor,
			value.recoveryReadyAck.actor,
		];
		if (
			value.orderedProducerAck.producerSeq < 1 ||
			value.orderedProducerAck.lastAcceptedEventDigest === null ||
			value.runnerClaim.executionExpiresAt !==
				value.durableRecoveryReceipt.originalExecutionExpiresAt ||
			value.runnerClaim.acceptedAt >= value.runnerClaim.executionExpiresAt ||
			value.recoveryReadyAck.rawAckAt < value.runnerClaim.acceptedAt ||
			value.recoveryReadyAck.rawAckAt >= value.runnerClaim.executionExpiresAt ||
			actors.some(
				(actor) =>
					executionCanonicalHash("ready-ack-actor", actor) !== actorHash,
			) ||
			value.digests.savedSessionIdHash !==
				value.runnerClaim.actor.savedSessionIdHash ||
			value.digests.runnerClaimHash !==
				executionRunnerClaimHash(value.runnerClaim) ||
			value.digests.orderedProducerAckHash !==
				executionOrderedProducerAckHash(value.orderedProducerAck) ||
			value.digests.durableRecoveryReceiptHash !==
				executionRecoveryReceiptHash(value.durableRecoveryReceipt) ||
			value.digests.recoveryReadyAckHash !==
				executionRecoveryReadyAckHash(value.recoveryReadyAck) ||
			value.recoveryReadyAck.runnerClaimHash !==
				value.digests.runnerClaimHash ||
			value.recoveryReadyAck.orderedProducerAckHash !==
				value.digests.orderedProducerAckHash ||
			value.recoveryReadyAck.durableRecoveryReceiptHash !==
				value.digests.durableRecoveryReceiptHash
		) {
			context.addIssue({
				code: "custom",
				message:
					"Raw ready projections do not match their immutable digest references",
			});
		}
	});

export type ExecutionRawReadyAck = z.infer<typeof executionRawReadyAckSchema>;
