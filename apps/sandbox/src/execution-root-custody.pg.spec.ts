import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { pool } from "@meetploy/db";
import { executionRootTransportJournalSchema } from "@meetploy/sandbox-core/private-root-custody";

import { executionLedgerStore as store } from "./execution-ledger-store.js";
import { ownedPgFixture } from "./testing/execution-controller.fixture.js";

import type { ExecutionRootTransportJournal } from "@meetploy/sandbox-core/private-root-custody";

async function persistedFixture() {
	const f = await ownedPgFixture();
	try {
		await f.service.install(f.scope, f.attemptId);
		const row = (await store.attempt(f.scope, f.attemptId))!,
			parent = (await store.allocation(f.scope))!,
			ready = row.journal.controllerReadyEvidence!,
			now = Date.now(),
			hash = "a".repeat(64);
		const target = {
			organizationId: row.organizationId,
			projectId: row.projectId,
			allocationId: row.allocationId,
			attemptId: row.id,
			epoch: row.epoch,
			bootId: row.bootId,
			physicalSandboxId: row.physicalSandboxId,
			assignedScopeHash: row.assignedScopeHash,
			platformControllerSha256: row.binding.platformControllerSha256,
			rootBootId: ready.subject.rootBootId,
			controllerInstanceId: ready.subject.controllerInstanceId,
			originalExecutionExpiresAt: parent.originalExecutionExpiresAt,
		};
		const observing = executionRootTransportJournalSchema.parse({
			schemaVersion: 1,
			intentId: randomUUID(),
			ownerBootId: randomUUID(),
			provider: "boat",
			providerHandle: row.providerHandle,
			target,
			controllerInstallRequestHash:
				row.journal.slots["controller-install"]!.requestHash,
			protectedBootstrapSha256: hash,
			initialIssuerHash: hash,
			recipientChallengeHash: hash,
			initialSourceProofHash: hash,
			initialSourceNotAfter: now + 10000,
			createdAt: now,
			deliveryExpiresAt: now + 10000,
			readExpiresAt: target.originalExecutionExpiresAt,
			state: "observing",
		});
		const prepared = executionRootTransportJournalSchema.parse({
			...observing,
			state: "prepared",
			prepared: {
				context: {
					protocol: "ploy-root-transport:v1",
					purpose: "root-control-read",
					target,
					rootProcess: { pid: 1234, startTicks: "5678" },
					registration: {
						controllerRegistrationId: ready.subject.controllerRegistrationId,
						registrationRevision: ready.registrationRevision,
						backendDeploymentId: ready.backendDeploymentId,
					},
					recipientPublicKeySha256: hash,
					provisionId: "PUBLIC-SYNTHETIC-provision",
					operatorOrigin: "https://ploy.invalid",
				},
				rootObservedAt: now,
				observationHash: hash,
				recipientEvidenceHash: hash,
				envelopeHash: hash,
				grantSha256: hash,
				ticketHash: hash,
				preparedAt: now,
			},
		});
		if (prepared.state !== "prepared") {
			throw Error("fixture");
		}
		const committed = executionRootTransportJournalSchema.parse({
			...prepared,
			state: "committed",
			receipt: {
				state: "committed",
				provisionId: prepared.prepared.context.provisionId,
				envelopeHash: hash,
				ticketHash: hash,
			},
			receiptObservedAt: now,
		});
		const write = async (value: ExecutionRootTransportJournal | undefined) =>
			await store.withAllocationLock(f.scope, async () => {
				const before = (await store.attempt(f.scope, f.attemptId))!,
					next = structuredClone(before);
				next.casRevision++;
				if (value === undefined) {
					delete next.journal.rootTransport;
				} else {
					next.journal.rootTransport = value;
				}
				await store.updateAttempt(f.scope, before.casRevision, next);
			});
		return { ...f, observing, prepared, committed, write };
	} catch (error) {
		await f.cleanup();
		throw error;
	}
}
function custodyPgTests() {
	it("ACTUAL PG commits ORIGINAL observing metadata and holds the active actor", async () => {
		const f = await persistedFixture();
		try {
			await f.write(f.observing);
			expect(
				(await store.attempt(f.scope, f.attemptId))?.journal.rootTransport,
			).toEqual(f.observing);
			expect((await store.allocation(f.scope))?.status).toBe("held");
		} finally {
			await f.cleanup();
		}
	});
	it("ACTUAL PG retains prepared/unknown holds and only exact forward historical receipt metadata releases its hold", async () => {
		const f = await persistedFixture();
		try {
			await f.write(f.observing);
			await f.write(f.prepared);
			expect((await store.allocation(f.scope))?.status).toBe("held");
			await f.write({ ...f.prepared, state: "unknown" });
			expect((await store.allocation(f.scope))?.status).toBe("held");
			await f.write(f.committed);
			expect((await store.allocation(f.scope))?.status).toBe("open");
			expect(
				(await store.attempt(f.scope, f.attemptId))?.journal.rootTransport,
			).toEqual(f.committed);
		} finally {
			await f.cleanup();
		}
	});
	it("ACTUAL PG never deletes, repins or resets unknown custody and rolls back its CAS", async () => {
		const f = await persistedFixture();
		try {
			await f.write(f.observing);
			const before = await store.attempt(f.scope, f.attemptId);
			for (const value of [
				undefined,
				{ ...f.observing, intentId: randomUUID() },
				{ ...f.observing, providerHandle: "other" },
			]) {
				await expect(f.write(value)).rejects.toThrow();
				expect(await store.attempt(f.scope, f.attemptId)).toEqual(before);
			}
			await f.write({ ...f.observing, state: "unknown" });
			await expect(f.write(f.prepared)).rejects.toThrow();
			expect((await store.allocation(f.scope))?.status).toBe("held");
		} finally {
			await f.cleanup();
		}
	});
	it("ACTUAL PG rejects fabricated initial prepared/committed and cross-Root context before mutation", async () => {
		const f = await persistedFixture();
		try {
			for (const value of [
				f.prepared,
				f.committed,
				{
					...f.observing,
					target: { ...f.observing.target, bootId: "other-root" },
				},
			]) {
				await expect(f.write(value)).rejects.toThrow();
			}
			expect(
				(await store.attempt(f.scope, f.attemptId))?.journal.rootTransport,
			).toBeUndefined();
		} finally {
			await f.cleanup();
		}
	});
	it("ACTUAL committed observing metadata survives caller acknowledgement loss and cannot be replaced", async () => {
		const f = await persistedFixture();
		try {
			await expect(
				(async () => {
					await f.write(f.observing);
					throw Error(
						"PUBLIC synthetic lost caller ACK AFTER actual SQL commit",
					);
				})(),
			).rejects.toThrow();
			expect(
				(await store.attempt(f.scope, f.attemptId))?.journal.rootTransport,
			).toEqual(f.observing);
			expect((await store.allocation(f.scope))?.status).toBe("held");
			await expect(
				f.write({ ...f.observing, intentId: randomUUID() }),
			).rejects.toThrow();
		} finally {
			await f.cleanup();
		}
	});
	it("ACTUAL lock connection loss AFTER committed custody but BEFORE unlock never permits replacement", async () => {
		const f = await persistedFixture();
		let terminated = false;
		try {
			await expect(
				store.withAllocationLock(f.scope, async () => {
					const before = (await store.attempt(f.scope, f.attemptId))!,
						next = structuredClone(before);
					next.casRevision++;
					next.journal.rootTransport = f.observing;
					await store.updateAttempt(f.scope, before.casRevision, next);
					const locked = await pool.query<{ pid: number }>(
						"SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted AND pid<>pg_backend_pid()",
					);
					expect(locked.rows).toHaveLength(1);
					const killed = await pool.query<{ terminated: boolean }>(
						"SELECT pg_terminate_backend($1) AS terminated",
						[locked.rows[0].pid],
					);
					terminated = killed.rows[0].terminated;
				}),
			).rejects.toThrow();
			expect(terminated).toBe(true);
			expect(
				(await store.attempt(f.scope, f.attemptId))?.journal.rootTransport,
			).toEqual(f.observing);
			expect((await store.allocation(f.scope))?.status).toBe("held");
			await expect(
				f.write({ ...f.observing, intentId: randomUUID() }),
			).rejects.toThrow();
		} finally {
			await f.cleanup();
		}
	});
	it("ACTUAL active custody hold survives unproved erase; existing positive erase fence retains history and releases", async () => {
		const f = await persistedFixture();
		try {
			await f.write(f.observing);
			await store.withAllocationLock(f.scope, async () => {
				const before = (await store.attempt(f.scope, f.attemptId))!,
					next = structuredClone(before);
				next.casRevision++;
				next.status = "erased";
				next.active = false;
				await expect(
					store.updateAttempt(f.scope, before.casRevision, next),
				).rejects.toThrow();
				expect((await store.allocation(f.scope))?.status).toBe("held");
				next.journal.slots.erase = {
					state: "committed",
					requestHash: "a".repeat(64),
					idempotencyKey: "PUBLIC-positive-fence-NOT-provider-proof",
					receiptId: "PUBLIC-erase-receipt",
					evidenceHash: "a".repeat(64),
					completedAt: Date.now(),
					providerOperationId: "PUBLIC-provider-delete",
				};
				await store.updateAttempt(f.scope, before.casRevision, next);
			});
			expect((await store.allocation(f.scope))?.status).toBe("open");
			expect(
				(await store.attempt(f.scope, f.attemptId))?.journal.rootTransport,
			).toEqual(f.observing);
		} finally {
			await f.cleanup();
		}
	});
}
describe.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"ACTUAL owned PG custody metadata/holds; receipts and Source synthetic NOT permission/provider proof",
	custodyPgTests,
);
