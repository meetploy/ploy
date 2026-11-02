import { expect, it } from "vitest";

import {
	assertExecutionControlClaimsTransition,
	executionControlClaimSchema,
	executionControlClaimsSchema,
} from "./execution-control-claim-contract.js";

function claim() {
	return executionControlClaimSchema.parse({
		id: "claim",
		action: "bootstrap-pinned",
		scopeHash: "a".repeat(64),
		controllerInstanceId: "controller",
		rootBootId: "root-boot",
		requestHash: "b".repeat(64),
		idempotencyKey: "operation-bootstrap",
		nonceHash: "c".repeat(64),
		planOperationId: "source-operation",
		planRevision: 1,
		planHash: "d".repeat(64),
		claimedAt: 1000,
		authorityExpiresAt: 31000,
		preClaimCasRevision: 3,
		claimCasRevision: 4,
		state: "intent",
	});
}
it("admits only an exact one-CAS new intent, not a permission or effect", () => {
	const value = claim();
	expect(() =>
		assertExecutionControlClaimsTransition([], [value], 3, 4),
	).not.toThrow();
	expect(() =>
		assertExecutionControlClaimsTransition([], [value], 4, 5),
	).toThrow();
	expect(() =>
		assertExecutionControlClaimsTransition(
			[],
			[{ ...value, state: "unknown" }],
			3,
			4,
		),
	).toThrow();
});
it("keeps legacy empty journals valid", () => {
	expect(executionControlClaimsSchema.parse([])).toEqual([]);
	expect(() =>
		assertExecutionControlClaimsTransition([], [], 3, 4),
	).not.toThrow();
});
it.each([
	"id",
	"scopeHash",
	"controllerInstanceId",
	"rootBootId",
	"requestHash",
	"idempotencyKey",
	"nonceHash",
	"planOperationId",
	"planRevision",
	"planHash",
	"claimedAt",
	"authorityExpiresAt",
	"preClaimCasRevision",
	"claimCasRevision",
] as const)("never replaces historical %s", (field) => {
	const before = claim();
	const after = {
		...before,
		[field]:
			typeof before[field] === "number"
				? Number(before[field]) + 1
				: field.endsWith("Hash") || field === "scopeHash"
					? "e".repeat(64)
					: "replacement",
	};
	expect(() =>
		assertExecutionControlClaimsTransition([before], [after], 4, 5),
	).toThrow();
});
it("never deletes, reorders or replays an unknown intent", () => {
	const before = claim();
	expect(() =>
		assertExecutionControlClaimsTransition([before], [], 4, 5),
	).toThrow();
	const unknown = { ...before, state: "unknown" as const };
	expect(() =>
		assertExecutionControlClaimsTransition([before], [unknown], 4, 5),
	).not.toThrow();
	expect(() =>
		assertExecutionControlClaimsTransition([unknown], [before], 5, 6),
	).toThrow();
});
it("requires final positive receipt/evidence and never mutates a committed receipt", () => {
	const before = claim();
	const committed = {
		...before,
		state: "committed" as const,
		completedAt: 1100,
		receiptId: "root-receipt",
		evidenceHash: "e".repeat(64),
	};
	expect(() =>
		assertExecutionControlClaimsTransition([before], [committed], 4, 5),
	).not.toThrow();
	expect(() =>
		assertExecutionControlClaimsTransition(
			[committed],
			[{ ...committed, receiptId: "replacement" }],
			5,
			6,
		),
	).toThrow();
	expect(
		executionControlClaimSchema.safeParse({ ...before, state: "committed" })
			.success,
	).toBe(false);
});
it.each(["nonceHash", "idempotencyKey", "id"] as const)(
	"rejects duplicated %s and same-stage new-key bypasses",
	(field) => {
		const before = claim();
		const next = {
			...before,
			id: "next",
			action: "restore" as const,
			idempotencyKey: "next-key",
			nonceHash: "e".repeat(64),
			[field]: before[field],
		};
		expect(executionControlClaimsSchema.safeParse([before, next]).success).toBe(
			false,
		);
		expect(
			executionControlClaimsSchema.safeParse([
				before,
				{ ...next, action: before.action },
			]).success,
		).toBe(false);
	},
);
it("never finalizes an earlier effect and admits another one in a single CAS", () => {
	const before = claim();
	const unknown = { ...before, state: "unknown" as const };
	const next = {
		...before,
		id: "next",
		action: "restore" as const,
		idempotencyKey: "next-key",
		nonceHash: "e".repeat(64),
		preClaimCasRevision: 4,
		claimCasRevision: 5,
	};
	expect(() =>
		assertExecutionControlClaimsTransition([before], [unknown, next], 4, 5),
	).toThrow();
});
it("bounds transfer indices and refuses mixed immutable manifests", () => {
	const first = {
		...claim(),
		action: "transfer-chunk" as const,
		chunk: {
			index: 0,
			sha256: "e".repeat(64),
			encodedBytes: 4,
			manifestHash: "f".repeat(64),
		},
	};
	const second = {
		...first,
		id: "second",
		nonceHash: "e".repeat(64),
		idempotencyKey: "chunk-one",
		chunk: { ...first.chunk, index: 1, manifestHash: "0".repeat(64) },
	};
	expect(executionControlClaimsSchema.safeParse([first]).success).toBe(true);
	expect(executionControlClaimsSchema.safeParse([first, second]).success).toBe(
		false,
	);
	expect(
		executionControlClaimSchema.safeParse({
			...first,
			chunk: { ...first.chunk, index: 256 },
		}).success,
	).toBe(false);
});

it("retains immutable original full assertion provenance without upgrading hashless legacy metadata", () => {
	const legacy = claim();
	const born = executionControlClaimSchema.parse({
		...legacy,
		executionAssertionHash: "e".repeat(64),
	});
	expect(executionControlClaimSchema.parse(legacy)).not.toHaveProperty(
		"executionAssertionHash",
	);
	expect(() =>
		assertExecutionControlClaimsTransition([], [born], 3, 4),
	).not.toThrow();
	expect(() =>
		assertExecutionControlClaimsTransition([legacy], [legacy], 4, 5),
	).not.toThrow();
	expect(() =>
		assertExecutionControlClaimsTransition([legacy], [born], 4, 5),
	).toThrow("EXECUTION_CONTROL_CLAIM_CONFLICT");
	expect(() =>
		assertExecutionControlClaimsTransition([born], [legacy], 4, 5),
	).toThrow("EXECUTION_CONTROL_CLAIM_CONFLICT");
	expect(() =>
		assertExecutionControlClaimsTransition(
			[born],
			[{ ...born, executionAssertionHash: "f".repeat(64) }],
			4,
			5,
		),
	).toThrow("EXECUTION_CONTROL_CLAIM_CONFLICT");
	expect(() =>
		assertExecutionControlClaimsTransition(
			[born],
			[{ ...born, state: "unknown" }],
			4,
			5,
		),
	).not.toThrow();
});
