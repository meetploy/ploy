import { randomUUID } from "node:crypto";

import { isSandboxCapabilityProfile } from "@meetploy/shared";

import type {
	SandboxCreationAttempt,
	SandboxCreationBinding,
} from "@meetploy/shared";

/** Local uncertainty bound, not a claim about the provider's undocumented key-retention duration. */
export const SANDBOX_CREATION_RETRY_MS = 10 * 60 * 1000;

/**
 * An attempt without a name can't be traced to a machine. After a day Boat has
 * dropped its key and the machine's time limit has stopped it.
 */
const UNNAMED_CREATION_ABANDON_MS = 24 * 60 * 60 * 1000;

/**
 * Whether an unanswered creation is past the point where repeating it with the
 * same key is allowed, and a machine it still produces can't be lost.
 */
export function isCreationAbandonable(
	attempt: SandboxCreationAttempt | null | undefined,
	now = Date.now(),
): boolean {
	return (
		attempt?.allocatedHandle === null &&
		now - attempt.createdAt >=
			(attempt.named ? SANDBOX_CREATION_RETRY_MS : UNNAMED_CREATION_ABANDON_MS)
	);
}

function validAttempt(value: unknown): value is SandboxCreationAttempt {
	if (!value || typeof value !== "object") {
		return false;
	}
	const attempt = value as Record<string, unknown>;
	const binding = attempt.binding as Record<string, unknown> | undefined;
	return (
		attempt.version === 1 &&
		typeof attempt.key === "string" &&
		/^[A-Za-z0-9_-]{1,128}$/.test(attempt.key) &&
		typeof attempt.requestHash === "string" &&
		/^[a-f0-9]{64}$/.test(attempt.requestHash) &&
		typeof attempt.createdAt === "number" &&
		Number.isSafeInteger(attempt.createdAt) &&
		attempt.createdAt > 0 &&
		typeof attempt.provider === "string" &&
		Boolean(attempt.provider) &&
		(attempt.allocatedHandle === null ||
			typeof attempt.allocatedHandle === "string") &&
		(attempt.policyKey === null || typeof attempt.policyKey === "string") &&
		Boolean(binding) &&
		(binding!.snapshotId === null || typeof binding!.snapshotId === "string") &&
		(binding!.profile === null || isSandboxCapabilityProfile(binding!.profile))
	);
}

/** Called only at the actual provider-create boundary, after a prior known unit is confirmed unusable. */
export function reserveSandboxCreation(
	current: unknown,
	requestHash: string,
	provider: string,
	binding: SandboxCreationBinding,
	policyKey: string | null,
	now = Date.now(),
): SandboxCreationAttempt {
	if (!/^[a-f0-9]{64}$/.test(requestHash)) {
		throw new Error("Invalid provider creation fingerprint");
	}
	if (current !== undefined && current !== null && !validAttempt(current)) {
		throw new Error(
			"Stored provider creation attempt is invalid; reconciliation required",
		);
	}
	if (current && validAttempt(current) && current.allocatedHandle === null) {
		if (
			current.requestHash !== requestHash ||
			current.provider !== provider ||
			current.binding.snapshotId !== binding.snapshotId ||
			current.binding.profile !== binding.profile ||
			current.policyKey !== policyKey
		) {
			throw new Error(
				"Provider creation input changed during an uncertain attempt; reconciliation required",
			);
		}
		if (
			now < current.createdAt ||
			now - current.createdAt >= SANDBOX_CREATION_RETRY_MS
		) {
			throw new Error(
				"Provider creation uncertainty deadline reached; reconciliation required without a new key",
			);
		}
		return current;
	}
	return {
		version: 1,
		key: randomUUID(),
		requestHash,
		createdAt: now,
		provider,
		binding: { ...binding },
		policyKey,
		allocatedHandle: null,
	};
}
