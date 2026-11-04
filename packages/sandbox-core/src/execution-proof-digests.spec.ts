import { describe, expect, it } from "vitest";

import {
	executionOrderedProducerAckHash,
	executionRawReadyAckSchema,
	executionRecoveryReadyAckHash,
	executionRecoveryReceiptHash,
	executionRunnerClaimHash,
	executionSavedSessionIdHash,
} from "./execution-proof-digests.js";

function fixture() {
	const actor = {
		tenantId: "tenant",
		taskId: "task",
		attemptId: "new-attempt",
		epoch: 2,
		bootId: "new-boot",
		conversationId: "conversation",
		savedSessionIdHash: executionSavedSessionIdHash("saved-acp-session"),
	};
	const runnerClaim = {
		actor,
		claimReceiptId: "first-claim",
		executionExpiresAt: 100000,
		acceptedAt: 1000,
	};
	const orderedProducerAck = {
		actor,
		producerSeq: 1,
		lastAcceptedEventDigest: "d".repeat(64),
	};
	const durableRecoveryReceipt = {
		actor,
		requestId: "resume-slot",
		storedLegacyRequestHash: "b".repeat(64),
		generation: "generation",
		reservationId: "sandbox-reservation",
		backupBindingHash: "c".repeat(64),
		predecessor: {
			attemptId: "old-attempt",
			epoch: 1,
			bootId: "old-boot",
			erasureReceiptId: "positive-erasure",
		},
		originalExecutionExpiresAt: 100000,
	};
	const runnerClaimHash = executionRunnerClaimHash(runnerClaim);
	const orderedProducerAckHash =
		executionOrderedProducerAckHash(orderedProducerAck);
	const durableRecoveryReceiptHash = executionRecoveryReceiptHash(
		durableRecoveryReceipt,
	);
	const recoveryReadyAck = {
		actor,
		readyAckReceiptId: "first-raw-ack",
		runnerClaimHash,
		orderedProducerAckHash,
		durableRecoveryReceiptHash,
		loadedSessionIdHash: actor.savedSessionIdHash,
		rawAckAt: 1100,
	};
	return {
		version: 2,
		authorityClass: "runner-ready-ack",
		status: "pending-publication",
		runnerClaim,
		orderedProducerAck,
		durableRecoveryReceipt,
		recoveryReadyAck,
		digests: {
			savedSessionIdHash: actor.savedSessionIdHash,
			runnerClaimHash,
			orderedProducerAckHash,
			durableRecoveryReceiptHash,
			recoveryReadyAckHash: executionRecoveryReadyAckHash(recoveryReadyAck),
		},
	};
}
function validProjection() {
	const value = fixture();
	expect(executionRawReadyAckSchema.parse(value).status).toBe(
		"pending-publication",
	);
	expect(executionSavedSessionIdHash("saved-acp-session")).toBe(
		value.runnerClaim.actor.savedSessionIdHash,
	);
	expect(executionSavedSessionIdHash("different-session")).not.toBe(
		value.runnerClaim.actor.savedSessionIdHash,
	);
}
function immutableProjection() {
	const value = fixture();
	expect(() =>
		executionRecoveryReceiptHash({
			...value.durableRecoveryReceipt,
			status: "restored",
		}),
	).toThrow();
	expect(() =>
		executionRunnerClaimHash({
			...value.runnerClaim,
			token: "private-token-not-permitted",
		}),
	).toThrow();
	expect(executionRunnerClaimHash(value.runnerClaim)).toBe(
		value.digests.runnerClaimHash,
	);
	expect(executionRecoveryReadyAckHash(value.recoveryReadyAck)).toBe(
		value.digests.recoveryReadyAckHash,
	);
	expect(
		executionRunnerClaimHash({ ...value.runnerClaim, acceptedAt: 1001 }),
	).not.toBe(value.digests.runnerClaimHash);
	expect(
		executionRecoveryReadyAckHash({
			...value.recoveryReadyAck,
			rawAckAt: 1101,
		}),
	).not.toBe(value.digests.recoveryReadyAckHash);
}
function mixedProjection() {
	const value = fixture();
	expect(() =>
		executionRawReadyAckSchema.parse({
			...value,
			recoveryReadyAck: {
				...value.recoveryReadyAck,
				loadedSessionIdHash: "f".repeat(64),
			},
		}),
	).toThrow();
	expect(() =>
		executionRawReadyAckSchema.parse({
			...value,
			runnerClaim: {
				...value.runnerClaim,
				actor: { ...value.runnerClaim.actor, bootId: "old-boot" },
			},
		}),
	).toThrow();
	expect(() =>
		executionRawReadyAckSchema.parse({
			...value,
			digests: { ...value.digests, runnerClaimHash: "f".repeat(64) },
		}),
	).toThrow();
}
function malformedBoundary() {
	const value = fixture();
	expect(() =>
		executionOrderedProducerAckHash({
			...value.orderedProducerAck,
			producerSeq: 0,
		}),
	).toThrow();
	expect(() =>
		executionRecoveryReceiptHash({
			...value.durableRecoveryReceipt,
			predecessor: { ...value.durableRecoveryReceipt.predecessor, epoch: 2 },
		}),
	).toThrow();
}
function lateAck() {
	const value = fixture();
	expect(() =>
		executionRawReadyAckSchema.parse({ ...value, status: "restored" }),
	).toThrow();
	expect(() =>
		executionRawReadyAckSchema.parse({
			...value,
			recoveryReadyAck: { ...value.recoveryReadyAck, rawAckAt: 100000 },
		}),
	).toThrow();
}
function zeroProducerReady() {
	const value = fixture();
	const orderedProducerAck = {
		...value.orderedProducerAck,
		producerSeq: 0,
		lastAcceptedEventDigest: null,
	};
	const orderedProducerAckHash =
		executionOrderedProducerAckHash(orderedProducerAck);
	const recoveryReadyAck = {
		...value.recoveryReadyAck,
		orderedProducerAckHash,
	};
	const digests = {
		...value.digests,
		orderedProducerAckHash,
		recoveryReadyAckHash: executionRecoveryReadyAckHash(recoveryReadyAck),
	};
	expect(() =>
		executionRawReadyAckSchema.parse({
			...value,
			orderedProducerAck,
			recoveryReadyAck,
			digests,
		}),
	).toThrow();
}

describe("immutable private recovery digest projections", () => {
	it(
		"keeps saved session identity stable and ACK facts bound to the fresh actor",
		validProjection,
	);
	it(
		"uses FIRST immutable claim/raw ACK, never mutable receipt status or lease renewal",
		immutableProjection,
	);
	it("rejects mixed actor, session or digest references", mixedProjection);
	it(
		"requires actual producer boundary and a fresh predecessor fence",
		malformedBoundary,
	);
	it("does not turn late/unknown raw ACK into published readiness", lateAck);
	it(
		"allows generic preload seq0 metadata but rejects recomputed zero-producer ready",
		zeroProducerReady,
	);
});
