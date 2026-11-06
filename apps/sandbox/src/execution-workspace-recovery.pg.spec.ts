import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { db, pool, tables } from "@meetploy/db";
import {
	executionAttemptRecordSchema,
	recoveryAdmissionSubjectSchema,
	PRIVATE_EXECUTION_SANDBOX_PREFIX,
	reserveWorkspaceRecovery,
	assertExecutionWorkspaceRecoveryBinding,
} from "@meetploy/sandbox-core";

import { PrivateExecutionAllocationService } from "./execution-allocation-service.js";
import { PrivateExecutionControllerService } from "./execution-controller-service.js";
import { executionLedgerStore as store } from "./execution-ledger-store.js";
import { certifiedOwnerPgFixture } from "./testing/execution-certified-owner-pg.fixture.js";
import { ownedPgFixture } from "./testing/execution-controller.fixture.js";

import type { executionWorkspaceReservationFixture as createReservationFixture } from "../../../packages/sandbox-core/dist/testing/execution-workspace-reservation.fixture.js";

async function legacyBirthDenied() {
	const f = await ownedPgFixture();
	try {
		const before = (await store.attempt(f.scope, f.attemptId))!;
		const eraseReceipt = `erase-${randomUUID()}`;
		const erased = executionAttemptRecordSchema.parse({
			...before,
			active: false,
			status: "erased",
			casRevision: before.casRevision + 1,
			journal: {
				...before.journal,
				slots: {
					...before.journal.slots,
					erase: {
						requestHash: "a".repeat(64),
						idempotencyKey: "erase",
						state: "committed",
						receiptId: eraseReceipt,
						evidenceHash: "b".repeat(64),
						completedAt: Date.now(),
						providerOperationId: "positive-storage-erasure",
					},
				},
			},
		});
		await store.withAllocationLock(f.scope, () =>
			store.updateAttempt(f.scope, before.casRevision, erased),
		);
		const {
			originalAdmissionReceiptId: _admission,
			originalDeadlineReceiptId: _deadline,
			originalFundingReceiptId: _funding,
			...parent
		} = f.initial;
		const physical = PRIVATE_EXECUTION_SANDBOX_PREFIX + randomUUID();
		const source = recoveryAdmissionSubjectSchema.parse({
			...parent,
			attemptId: `new-${randomUUID()}`,
			epoch: 2,
			bootId: `new-boot-${randomUUID()}`,
			reservationId: "sandbox-only",
			reservationIntentHash: "c".repeat(64),
			committedRecoveryReceiptId: "resume",
			predecessorAttemptId: before.id,
			predecessorEpoch: before.epoch,
			predecessorBootId: before.bootId,
			predecessorErasureReceiptId: eraseReceipt,
			backupBindingHash: "d".repeat(64),
			savedSessionIdHash: "e".repeat(64),
		});
		const next = executionAttemptRecordSchema.parse({
			...before,
			id: source.attemptId,
			epoch: 2,
			bootId: source.bootId,
			sandboxId: `sandbox-${randomUUID()}`,
			physicalSandboxId: physical,
			active: true,
			status: "reserved",
			casRevision: 1,
			providerHandle: null,
			idempotencyKey: `recovery-${randomUUID()}`,
			requestHash: "f".repeat(64),
			binding: { ...before.binding, source, physicalSandboxId: physical },
			journal: { schemaVersion: 2, slots: {}, chunks: [] },
		});
		const allocation = (await store.allocation(f.scope))!;
		await expect(
			store.withAllocationLock(f.scope, () =>
				store.reserveNext(f.scope, allocation.casRevision, next, {
					image: "fixture",
					volumeName: "fixture",
				}),
			),
		).rejects.toThrow();
		expect((await store.allocation(f.scope))?.currentAttemptId).toBe(before.id);
		expect(await store.attempt(f.scope, next.id)).toBeNull();
	} finally {
		await f.cleanup();
	}
}
describe.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual owned PostgreSQL workspace recovery birth guards",
	() => {
		it(
			"legacy descriptor-absent recovery cannot reserve a new effect-capable attempt",
			legacyBirthDenied,
		);
	},
);
async function workspacePg() {
	const url = new URL(process.env.DATABASE_URL ?? "");
	if (
		!["127.0.0.1", "localhost"].includes(url.hostname) ||
		url.pathname !== "/ploytest" ||
		url.search ||
		url.hash
	) {
		throw new Error("Owned loopback ploytest fixture required");
	}
	const loaded = (await import(
		new URL(
			"../../../packages/sandbox-core/src/testing/execution-workspace-reservation.fixture.ts",
			import.meta.url,
		).href
	)) as {
		executionWorkspaceReservationFixture: typeof createReservationFixture;
	};
	const f = loaded.executionWorkspaceReservationFixture();
	const ownerFixture = certifiedOwnerPgFixture(f.scope, f.issuer, {
		platformControllerSha256: f.plan.platformControllerSha256,
		policyPublicationHash: f.plan.policyPublicationHash,
		configurationPolicyRevision: f.plan.configurationPolicyRevision,
	});
	let seeded = false;
	const cleanup = async () => {
		if (!seeded) {
			return;
		}
		await ownerFixture.cleanupRecipe();
		for (const table of [
			"execution_attempt",
			"execution_allocation",
			"trusted_backend_issuer",
			"sandbox",
			"project",
		]) {
			await pool.query(`DELETE FROM ${table} WHERE organization_id=$1`, [
				f.scope.organizationId,
			]);
		}
		await ownerFixture.cleanup();
		await pool.query("DELETE FROM organization WHERE id=$1", [
			f.scope.organizationId,
		]);
	};
	try {
		await db.insert(tables.organization).values({
			id: f.scope.organizationId,
			name: "Owned V3 recovery fixture",
		});
		seeded = true;
		await db.insert(tables.project).values({
			id: f.scope.projectId,
			organizationId: f.scope.organizationId,
			name: "V3 recovery",
			deploymentUrl: `${f.scope.projectId}.example.test`,
		});
		const signer = await f.options.loadRequestSigner(f.issuer);
		if (!signer || typeof signer.privateKey !== "string") {
			throw Error("PUBLIC fixture request key missing");
		}
		await ownerFixture.seed({
			[f.issuer.publicMetadata.requestPrivateKeyRef]: signer.privateKey,
		});
		await db.insert(tables.trustedBackendIssuer).values(f.issuer);
		const first = executionAttemptRecordSchema.parse({
			...f.previous,
			active: true,
			status: "reserved",
			casRevision: 1,
			journal: { schemaVersion: 2, slots: {}, chunks: [] },
		});
		await store.withAllocationLock(f.scope, async () => {
			await store.reserveInitial(f.parent, first, {
				image: "fixture",
				volumeName: "fixture",
			});
			await store.updateAttempt(f.scope, 1, f.previous);
		});
		return { ...f, options: { ...f.options, store }, cleanup };
	} catch (error) {
		await cleanup();
		throw error;
	}
}
async function actualV3Birth() {
	const f = await workspacePg();
	try {
		const receipt = await reserveWorkspaceRecovery(f.descriptor, 1, f.options);
		const row = (await store.attempt(f.scope, receipt.attemptId))!;
		expect(row.journal.recoveryAdmissionV3).toEqual(f.descriptor);
		expect(row.binding.source).toEqual(f.derived.subject);
		expect(row.binding.source.contentHash).toBe(
			f.descriptor.workspaceContentHash,
		);
		expect(row.providerHandle).toBeNull();
		expect(row.journal.slots).toEqual({});
		expect((await store.allocation(f.scope))?.casRevision).toBe(2);
		expect(() => assertExecutionWorkspaceRecoveryBinding(row)).not.toThrow();
		const removed = executionAttemptRecordSchema.parse({
			...row,
			casRevision: row.casRevision + 1,
			journal: { ...row.journal, recoveryAdmissionV3: undefined },
		});
		await expect(
			store.withAllocationLock(f.scope, () =>
				store.updateAttempt(f.scope, row.casRevision, removed),
			),
		).rejects.toThrow("WORKSPACE_BINDING_IMMUTABLE");
	} finally {
		await f.cleanup();
	}
}
async function actualRacedBirth() {
	const f = await workspacePg();
	try {
		const result = await Promise.allSettled([
			reserveWorkspaceRecovery(f.descriptor, 1, f.options),
			reserveWorkspaceRecovery(f.descriptor, 1, f.options),
		]);
		expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect((await store.allocation(f.scope))?.casRevision).toBe(2);
		expect(
			(await store.attempt(f.scope, f.derived.subject.attemptId))?.journal
				.recoveryAdmissionV3,
		).toEqual(f.descriptor);
	} finally {
		await f.cleanup();
	}
}
async function actualLegacyBackfillAndEffectDenied() {
	const f = await workspacePg();
	try {
		const physical = PRIVATE_EXECUTION_SANDBOX_PREFIX + randomUUID();
		const legacy = executionAttemptRecordSchema.parse({
			...f.previous,
			id: f.derived.subject.attemptId,
			sandboxId: `legacy-${randomUUID()}`,
			physicalSandboxId: physical,
			epoch: f.derived.subject.epoch,
			bootId: f.derived.subject.bootId,
			active: true,
			status: "reserved",
			providerHandle: null,
			casRevision: 1,
			requestHash: "a".repeat(64),
			idempotencyKey: f.derived.subject.committedRecoveryReceiptId,
			binding: {
				...f.previous.binding,
				source: f.derived.subject,
				physicalSandboxId: physical,
			},
			journal: { schemaVersion: 2, slots: {}, chunks: [] },
		});
		await db.insert(tables.sandbox).values({
			id: legacy.sandboxId,
			organizationId: f.scope.organizationId,
			projectId: f.scope.projectId,
			externalId: physical,
			image: "fixture",
			volumeName: "fixture",
		});
		await db.insert(tables.executionAttempt).values(legacy);
		await pool.query(
			"UPDATE execution_allocation SET current_attempt_id=$1,cas_revision=2 WHERE id=$2",
			[legacy.id, f.scope.allocationId],
		);
		const row = (await store.attempt(f.scope, legacy.id))!;
		expect(row.journal.recoveryAdmissionV3).toBeUndefined();
		expect(() => assertExecutionWorkspaceRecoveryBinding(row)).toThrow(
			"WORKSPACE_BINDING_REQUIRED",
		);
		const appended = executionAttemptRecordSchema.parse({
			...row,
			casRevision: 2,
			journal: { ...row.journal, recoveryAdmissionV3: f.descriptor },
		});
		await expect(
			store.withAllocationLock(f.scope, () =>
				store.updateAttempt(f.scope, 1, appended),
			),
		).rejects.toThrow("WORKSPACE_BINDING_IMMUTABLE");
		const launch = vi.fn(async () => {
			throw new Error("unexpected provider");
		});
		const allocate = new PrivateExecutionAllocationService({
			store,
			runtime: {
				name: "boat",
				launch,
				absoluteLeaseReceipt: vi.fn(() => {
					throw new Error("unexpected provider");
				}),
			},
			loadSigners: vi.fn(async () => null),
			loadRecipe: vi.fn(async () => null),
		});
		await expect(allocate.allocate(f.scope, legacy.id)).rejects.toThrow(
			"WORKSPACE_BINDING_REQUIRED",
		);
		const exec = vi.fn(async () => {
			throw new Error("unexpected Root");
		});
		const controller = new PrivateExecutionControllerService({
			store,
			runtime: {
				name: "boat",
				exec,
				writeFile: vi.fn(async () => undefined),
				inspectState: vi.fn(async () => "running" as const),
			},
			loadSigners: vi.fn(async () => null),
		});
		await expect(controller.install(f.scope, legacy.id)).rejects.toThrow(
			"WORKSPACE_BINDING_REQUIRED",
		);
		expect(launch).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	} finally {
		await f.cleanup();
	}
}
describe.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual fresh signed V3 reservation and immutable legacy boundaries",
	() => {
		it(
			"persists exact original descriptor at birth and cannot remove it",
			actualV3Birth,
		);
		it("allows only one raced actual birth", actualRacedBirth);
		it(
			"reads old rows but refuses backfill, provider create and controller install",
			actualLegacyBackfillAndEffectDenied,
		);
	},
);
async function actualExpiryRollsBack(target: number) {
	const f = await workspacePg();
	let checks = 0;
	try {
		const guarded = {
			...store,
			reserveNext: async (...args: Parameters<typeof store.reserveNext>) => {
				const [scope, cas, next, storage, admission] = args;
				await store.reserveNext(scope, cas, next, storage, () => {
					if (++checks === target) {
						f.advance(30000);
					}
					admission?.();
				});
			},
		};
		await expect(
			reserveWorkspaceRecovery(f.descriptor, 1, {
				...f.options,
				store: guarded,
			}),
		).rejects.toThrow("EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE");
		expect(checks).toBeGreaterThanOrEqual(target);
		expect((await store.allocation(f.scope))?.currentAttemptId).toBe(
			f.previous.id,
		);
		expect((await store.allocation(f.scope))?.casRevision).toBe(1);
		expect(
			await store.attempt(f.scope, f.derived.subject.attemptId),
		).toBeNull();
	} finally {
		await f.cleanup();
	}
}
describe.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual transaction admission deadline fences",
	() => {
		it("expiry after predecessor read prevents birth", () =>
			actualExpiryRollsBack(4));
		it("expiry after row insertion rolls back the whole birth transaction", () =>
			actualExpiryRollsBack(6));
	},
);
async function actualUnknownCommitAckCannotReplay() {
	const f = await workspacePg();
	const reserve = vi.fn(
		async (...args: Parameters<typeof store.reserveNext>) => {
			await store.reserveNext(...args);
			throw new Error("SYNTHETIC lost actual commit ACK");
		},
	);
	try {
		const options = { ...f.options, store: { ...store, reserveNext: reserve } };
		await expect(
			reserveWorkspaceRecovery(f.descriptor, 1, options),
		).rejects.toThrow("EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE");
		expect(
			(await store.attempt(f.scope, f.derived.subject.attemptId))?.journal
				.recoveryAdmissionV3,
		).toEqual(f.descriptor);
		await expect(
			reserveWorkspaceRecovery(f.descriptor, 1, options),
		).rejects.toThrow("EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE");
		expect(reserve).toHaveBeenCalledTimes(1);
		expect((await store.allocation(f.scope))?.casRevision).toBe(2);
	} finally {
		await f.cleanup();
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual committed metadata with lost ACK is retained but never replayed or treated as an effect permit",
	actualUnknownCommitAckCannotReplay,
);
