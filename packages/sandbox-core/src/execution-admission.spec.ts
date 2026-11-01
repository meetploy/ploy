import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import {
	deriveInitialExecutionAdmission,
	deriveRecoveryExecutionAdmission,
} from "./execution-admission.js";

const hash = "a".repeat(64);
function descriptor() {
	return {
		schemaVersion: 2,
		route: "private-execution-v2",
		admissionRecordId: "server-first-record",
		enrollment: {
			organizationId: "org",
			projectId: "project",
			trustedBackendOwnerId: "operator",
			backendPrincipalId: "backend",
			backendDeploymentId: "deployment",
			allocationIssuerId: "issuer",
			delegationHash: hash,
			backendResponseSigner: {
				role: "backend-response",
				issuerId: "issuer",
				keyId: "response-key",
				issuerRevisionAtAdmission: 2,
				keyRevisionAtAdmission: 3,
				registryRevisionAtAdmission: 4,
			},
		},
		actor: {
			tenantId: "tenant",
			taskOwnerId: "actual-owner",
			repositoryAuthorizationId: "actual-repository-grant",
			taskId: "task",
			conversationId: "conversation",
			logicalSandboxId: "phantom-task",
			attemptId: "first-attempt",
			epoch: 1,
			reservedBootId: "private-first-boot",
		},
		original: {
			storedLegacyCreateRequestHash: hash,
			executionExpiresAt: 100000,
			applicationRuntimeSha256: hash,
		},
		funding: {
			operation: "create",
			tenantId: "tenant",
			taskId: "task",
			reservationId: "real-create-reservation",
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
}
function initialDerivation() {
	const input = descriptor();
	const result = deriveInitialExecutionAdmission(input);
	expect(result.subject.contentHash).toBe(
		input.original.storedLegacyCreateRequestHash,
	);
	expect(result.subject.bootId).toBe(input.actor.reservedBootId);
	expect(result.subject.allocationId).toBe(result.allocationId);
	expect(result.subject.reservationId).toBe(input.funding.reservationId);
	expect(result.subject.originalAdmissionReceiptId).toBe(
		result.receipts.originalAdmissionReceiptId,
	);
	expect(result.subject).not.toHaveProperty("physicalSandboxId");
	expect(deriveInitialExecutionAdmission(input)).toEqual(result);
}
function rejectUnpublishedOrMismatchedData() {
	const input = descriptor();
	expect(() =>
		deriveInitialExecutionAdmission({
			...input,
			policy: { ...input.policy, runtimePin: undefined },
		}),
	).toThrow();
	expect(() =>
		deriveInitialExecutionAdmission({
			...input,
			funding: { ...input.funding, tenantId: "other" },
		}),
	).toThrow();
	expect(() =>
		deriveInitialExecutionAdmission({
			...input,
			original: { ...input.original, applicationRuntimeSha256: "c".repeat(64) },
		}),
	).toThrow();
	expect(() =>
		deriveInitialExecutionAdmission({ ...input, trusted: true }),
	).toThrow();
}
function recoveryPreservesOriginal() {
	const initial = descriptor();
	const old = deriveInitialExecutionAdmission(initial);
	const input = {
		schemaVersion: 2,
		initial,
		resumeRecordId: "committed-resume",
		storedLegacyResumeRequestHash: hash,
		committedRecoveryReceiptId: "actual-resume-receipt",
		proposed: {
			attemptId: "new-attempt",
			epoch: 2,
			reservedBootId: "new-private-boot",
		},
		predecessor: {
			attemptId: "first-attempt",
			epoch: 1,
			bootId: "private-first-boot",
			erasureReceiptId: "positive-erasure",
		},
		funding: {
			operation: "restore",
			tenantId: "tenant",
			taskId: "task",
			reservationId: "new-sandbox-reservation",
			storedLegacyBudgetRequestHash: hash,
			heldSandbox: true,
			heldTurn: false,
			dailyTurnDebit: 0,
		},
		backupBindingHash: hash,
		savedSessionIdHash: hash,
	};
	const result = deriveRecoveryExecutionAdmission(input);
	expect(result.parentContentHash).toBe(old.parentContentHash);
	expect(result.allocationId).toBe(old.allocationId);
	expect(result.subject.executionExpiresAt).toBe(
		initial.original.executionExpiresAt,
	);
	expect(result.subject.bootId).toBe("new-private-boot");
	expect(() =>
		deriveRecoveryExecutionAdmission({
			...input,
			proposed: { ...input.proposed, epoch: 1 },
		}),
	).toThrow();
}
it(
	"derives acyclic initial IDs only from the strict FIRST descriptor without physical/controller claims",
	initialDerivation,
);
it(
	"rejects missing committed runtime pin and mismatched real-source bindings",
	rejectUnpublishedOrMismatchedData,
);
it(
	"derives recovery intent from committed facts without changing original parent or deadline",
	recoveryPreservesOriginal,
);
function rejectGettersBeforeZodNormalization() {
	const original = descriptor();
	let reads = 0;
	const raw = Object.defineProperty({ ...original }, "actor", {
		enumerable: true,
		get() {
			reads++;
			return original.actor;
		},
	});
	expect(() => deriveInitialExecutionAdmission(raw)).toThrow();
	expect(reads).toBe(0);
	expect(() =>
		deriveInitialExecutionAdmission({ ...original, toJSON: () => original }),
	).toThrow();
}
function everyStoredFieldBindsReceipt() {
	const original = descriptor();
	const expected =
		deriveInitialExecutionAdmission(original).receipts
			.originalAdmissionReceiptId;
	function visit(value: unknown, path: string[]) {
		if (value && typeof value === "object") {
			for (const [key, child] of Object.entries(value)) {
				visit(child, [...path, key]);
			}
			return;
		}
		const copy: Record<string, unknown> = structuredClone(original);
		let target: Record<string, unknown> = copy;
		for (const key of path.slice(0, -1)) {
			target = target[key] as Record<string, unknown>;
		}
		const key = path.at(-1)!;
		target[key] =
			typeof value === "string"
				? value.length === 64
					? "c".repeat(64)
					: value + "-changed"
				: typeof value === "number"
					? value + 1
					: !value;
		try {
			expect(
				deriveInitialExecutionAdmission(copy).receipts
					.originalAdmissionReceiptId,
			).not.toBe(expected);
		} catch (error) {
			if (error instanceof Error && error.name === "AssertionError") {
				throw error;
			}
		}
	}
	visit(original, []);
}
it(
	"rejects descriptor accessors before Zod can normalize untrusted objects",
	rejectGettersBeforeZodNormalization,
);
it(
	"binds every stored descriptor field or rejects its inconsistent mutation",
	everyStoredFieldBindsReceipt,
);
function strictRawJsonAndSeparatedDomains() {
	const input = descriptor();
	const value = deriveInitialExecutionAdmission(input);
	expect(deriveInitialExecutionAdmission(JSON.stringify(input))).toEqual(value);
	const duplicate = JSON.stringify(input).replace(
		'"schemaVersion":2',
		'"schemaVersion":2,"schemaVersion":2',
	);
	expect(() => deriveInitialExecutionAdmission(duplicate)).toThrow();
	const hashes = [
		...Object.values(value.receipts),
		value.allocationId,
		value.parentContentHash,
		value.reservationIntentHash,
	];
	expect(new Set(hashes).size).toBe(hashes.length);
	expect(hashes.every((hash) => /^[a-f0-9]{64}$/.test(hash))).toBe(true);
	expect(
		deriveInitialExecutionAdmission({
			...input,
			admissionRecordId: "different-FIRST-record",
		}).allocationId,
	).not.toBe(value.allocationId);
}
it(
	"rejects duplicate raw input and derives separate deterministic receipt/parent/intent domains",
	strictRawJsonAndSeparatedDomains,
);
function publicAdmissionGoldens() {
	const vectors = JSON.parse(
		readFileSync(
			new URL("./execution-admission.vectors.json", import.meta.url),
			"utf8",
		),
	) as {
		initial: { input: unknown; expected: unknown };
		recovery: { input: unknown; expected: unknown };
	};
	expect(deriveInitialExecutionAdmission(vectors.initial.input)).toEqual(
		vectors.initial.expected,
	);
	expect(deriveRecoveryExecutionAdmission(vectors.recovery.input)).toEqual(
		vectors.recovery.expected,
	);
}
it(
	"matches the public cross-repo initial/recovery descriptor and acyclic hash vectors",
	publicAdmissionGoldens,
);
