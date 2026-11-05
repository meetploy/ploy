import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
	executionAttemptRecordSchema,
	executionControlClaimSchema,
} from "@meetploy/sandbox-core";

import { executionLedgerStore as store } from "./execution-ledger-store.js";
import { ownedPgFixture } from "./testing/execution-controller.fixture.js";

/** Actual owned persistence only; synthetic plans are NOT Source authorization or Root effect grants. */
async function claimedFixture(chunk = false) {
	const f = await ownedPgFixture();
	try {
		await f.service.install(f.scope, f.attemptId);
		await store.withAllocationLock(f.scope, async () => {
			const before = await store.attempt(f.scope, f.attemptId);
			if (!before?.journal.controllerReadyEvidence) {
				throw new Error("Missing synthetic committed controller");
			}
			const next = structuredClone(before),
				evidence = before.journal.controllerReadyEvidence;
			const now = Date.now(),
				hash = "a".repeat(64);
			next.casRevision++;
			const claim = executionControlClaimSchema.parse({
				id: randomUUID(),
				action: chunk ? "transfer-chunk" : "bootstrap-pinned",
				scopeHash: next.assignedScopeHash,
				controllerInstanceId: evidence.subject.controllerInstanceId,
				rootBootId: evidence.subject.rootBootId,
				requestHash: hash,
				idempotencyKey: "synthetic-source-operation",
				nonceHash: "b".repeat(64),
				planOperationId: "synthetic-plan-not-authority",
				planRevision: 1,
				planHash: "c".repeat(64),
				claimedAt: now,
				authorityExpiresAt: now + 30000,
				preClaimCasRevision: before.casRevision,
				claimCasRevision: next.casRevision,
				state: "intent",
				...(chunk
					? {
							chunk: {
								index: 0,
								sha256: hash,
								encodedBytes: 4,
								manifestHash: "d".repeat(64),
							},
						}
					: {}),
			});
			next.journal.controlClaims = [claim];
			if (chunk) {
				next.status = "restoring";
				next.journal.slots.manifest = {
					requestHash: "d".repeat(64),
					idempotencyKey: "manifest",
					state: "committed",
					receiptId: "manifest-receipt",
					evidenceHash: "e".repeat(64),
					completedAt: now,
				};
			} else {
				next.journal.slots["application-bootstrap"] = {
					requestHash: hash,
					idempotencyKey: claim.idempotencyKey,
					state: "intent",
				};
			}
			await store.updateAttempt(f.scope, before.casRevision, next);
		});
		return f;
	} catch (error) {
		await f.cleanup();
		throw error;
	}
}

describe.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual bounded control-claim persistence, no permissions or effects",
	() => {
		it("commits nonce metadata and own stage in one CAS and holds pending allocation", async () => {
			const f = await claimedFixture();
			try {
				await store.withAllocationLock(f.scope, async () => {
					const row = await store.attempt(f.scope, f.attemptId),
						parent = await store.allocation(f.scope);
					expect(row?.journal.controlClaims).toHaveLength(1);
					expect(row?.journal.slots["application-bootstrap"]?.state).toBe(
						"intent",
					);
					expect(row?.journal.controlClaims?.[0].claimCasRevision).toBe(
						row?.casRevision,
					);
					expect(parent?.status).toBe("held");
				});
			} finally {
				await f.cleanup();
			}
		});
		it("holds a pending chunk even when every ordinary journal slot is committed", async () => {
			const f = await claimedFixture(true);
			try {
				await store.withAllocationLock(f.scope, async () => {
					const row = await store.attempt(f.scope, f.attemptId),
						parent = await store.allocation(f.scope);
					expect(
						Object.values(row?.journal.slots ?? {}).every(
							(slot) => slot?.state === "committed",
						),
					).toBe(true);
					expect(parent?.status).toBe("held");
				});
			} finally {
				await f.cleanup();
			}
		});
		it.each(["delete", "nonce", "plan", "root", "reopen-unknown"])(
			"rejects %s of an existing claim without advancing CAS",
			async (mode) => {
				const f = await claimedFixture();
				try {
					await store.withAllocationLock(f.scope, async () => {
						let before = await store.attempt(f.scope, f.attemptId);
						if (!before?.journal.controlClaims?.[0]) {
							throw new Error("Missing synthetic claim");
						}
						if (mode === "reopen-unknown") {
							const uncertain = structuredClone(before);
							uncertain.casRevision++;
							uncertain.journal.controlClaims![0].state = "unknown";
							uncertain.journal.slots["application-bootstrap"]!.state =
								"unknown";
							await store.updateAttempt(f.scope, before.casRevision, uncertain);
							before = uncertain;
						}
						const next = structuredClone(before);
						next.casRevision++;
						if (mode === "delete") {
							delete next.journal.controlClaims;
						}
						if (mode === "nonce") {
							next.journal.controlClaims![0].nonceHash = "f".repeat(64);
						}
						if (mode === "plan") {
							next.journal.controlClaims![0].planOperationId =
								"replacement-plan";
						}
						if (mode === "root") {
							next.journal.controlClaims![0].rootBootId = "replacement-root";
						}
						if (mode === "reopen-unknown") {
							next.journal.controlClaims![0].state = "intent";
							next.journal.slots["application-bootstrap"]!.state = "intent";
						}
						await expect(
							store.updateAttempt(f.scope, before.casRevision, next),
						).rejects.toThrow();
						expect(await store.attempt(f.scope, f.attemptId)).toEqual(before);
					});
				} finally {
					await f.cleanup();
				}
			},
		);
		it("rejects a claim that has no matching own journal stage", async () => {
			const f = await claimedFixture();
			try {
				await store.withAllocationLock(f.scope, async () => {
					const before = await store.attempt(f.scope, f.attemptId);
					if (!before) {
						throw new Error("Missing synthetic attempt");
					}
					const next = structuredClone(before);
					next.casRevision++;
					delete next.journal.slots["application-bootstrap"];
					expect(executionAttemptRecordSchema.safeParse(next).success).toBe(
						false,
					);
					await expect(
						store.updateAttempt(f.scope, before.casRevision, next),
					).rejects.toThrow();
				});
			} finally {
				await f.cleanup();
			}
		});
	},
);
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"releases only the confirmed erased actor's hold while preserving unknown claim history in actual PG",
	async () => {
		const f = await claimedFixture(true);
		try {
			await store.withAllocationLock(f.scope, async () => {
				const before = await store.attempt(f.scope, f.attemptId);
				if (!before?.journal.controlClaims?.[0]) {
					throw new Error("Missing synthetic chunk claim");
				}
				const unknown = structuredClone(before);
				unknown.casRevision++;
				unknown.journal.controlClaims![0].state = "unknown";
				await store.updateAttempt(f.scope, before.casRevision, unknown);
				expect((await store.allocation(f.scope))?.status).toBe("held");
				const erased = structuredClone(unknown);
				erased.casRevision++;
				erased.status = "erased";
				erased.active = false;
				erased.journal.slots.erase = {
					requestHash: "f".repeat(64),
					idempotencyKey: "erase",
					state: "committed",
					receiptId: "synthetic-positive-erasure",
					evidenceHash: "e".repeat(64),
					providerOperationId: "synthetic-completed-delete",
					completedAt: Date.now(),
				};
				const unconfirmed = structuredClone(erased);
				delete unconfirmed.journal.slots.erase;
				await expect(
					store.updateAttempt(f.scope, unknown.casRevision, unconfirmed),
				).rejects.toThrow();
				expect((await store.allocation(f.scope))?.status).toBe("held");
				await store.updateAttempt(f.scope, unknown.casRevision, erased);
				const saved = await store.attempt(f.scope, f.attemptId);
				expect(saved?.active).toBe(false);
				expect(saved?.journal.controlClaims).toEqual(
					unknown.journal.controlClaims,
				);
				expect((await store.allocation(f.scope))?.status).toBe("open");
			});
		} finally {
			await f.cleanup();
		}
	},
);
