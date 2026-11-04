import { expect, it } from "vitest";

import { executionControlClaimSchema } from "@meetploy/sandbox-core";

import { fixture } from "./testing/execution-controller.fixture.js";

it("confirmed erasure releases a chunk-only unknown hold without deleting or falsely committing history", async () => {
	const f = fixture();
	await f.service.install(f.scope, f.initial.attemptId);
	const store = f.options.store;
	await store.withAllocationLock(f.scope, async () => {
		const before = await store.attempt(f.scope, f.initial.attemptId);
		if (!before?.journal.controllerReadyEvidence) {
			throw new Error("Missing committed controller fixture");
		}
		const pending = structuredClone(before);
		const now = Date.now(),
			hash = "a".repeat(64);
		pending.casRevision++;
		pending.status = "restoring";
		pending.journal.slots.manifest = {
			requestHash: "d".repeat(64),
			idempotencyKey: "manifest",
			state: "committed",
			receiptId: "SYNTHETIC_MANIFEST",
			evidenceHash: "e".repeat(64),
			completedAt: now,
		};
		pending.journal.controlClaims = [
			executionControlClaimSchema.parse({
				id: "SYNTHETIC_CHUNK_CLAIM",
				action: "transfer-chunk",
				scopeHash: pending.assignedScopeHash,
				controllerInstanceId:
					before.journal.controllerReadyEvidence.subject.controllerInstanceId,
				rootBootId: before.journal.controllerReadyEvidence.subject.rootBootId,
				requestHash: hash,
				idempotencyKey: "chunk-zero",
				nonceHash: "b".repeat(64),
				planOperationId: "SYNTHETIC_PLAN_NO_AUTHORITY",
				planRevision: 1,
				planHash: "c".repeat(64),
				claimedAt: now,
				authorityExpiresAt: now + 30000,
				preClaimCasRevision: before.casRevision,
				claimCasRevision: pending.casRevision,
				state: "intent",
				chunk: {
					index: 0,
					sha256: hash,
					encodedBytes: 4,
					manifestHash: "d".repeat(64),
				},
			}),
		];
		await store.updateAttempt(f.scope, before.casRevision, pending);
		expect((await store.allocation(f.scope))?.status).toBe("held");
		const unknown = structuredClone(pending);
		unknown.casRevision++;
		unknown.journal.controlClaims![0].state = "unknown";
		await store.updateAttempt(f.scope, pending.casRevision, unknown);
		expect((await store.allocation(f.scope))?.status).toBe("held");
		expect(
			Object.values(unknown.journal.slots).every(
				(slot) => slot?.state === "committed",
			),
		).toBe(true);
		const erased = structuredClone(unknown);
		erased.casRevision++;
		erased.active = false;
		erased.status = "erased";
		erased.journal.slots.erase = {
			requestHash: "f".repeat(64),
			idempotencyKey: "erase",
			state: "committed",
			receiptId: "SYNTHETIC_CONFIRMED_ERASURE",
			evidenceHash: "e".repeat(64),
			providerOperationId: "SYNTHETIC_PROVIDER_DELETE",
			completedAt: now,
		};
		await store.updateAttempt(f.scope, unknown.casRevision, erased);
		const saved = await store.attempt(f.scope, f.initial.attemptId);
		expect(saved?.status).toBe("erased");
		expect(saved?.active).toBe(false);
		expect(saved?.journal.controlClaims?.[0].state).toBe("unknown");
		expect(saved?.journal.controlClaims).toEqual(unknown.journal.controlClaims);
		expect((await store.allocation(f.scope))?.status).toBe("open");
	});
});
