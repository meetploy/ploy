import { describe, expect, it } from "vitest";

import { executionCanonicalHash } from "./execution-authority.js";
import { claimExecutionControl } from "./execution-control-receiver.js";
import { executionControlReceiverFixture } from "./testing/execution-control-receiver.fixture.js";

import type { ExecutionLedgerStore } from "./execution-ledger.js";

interface DatabaseFixture {
	db: {
		insert: (table: unknown) => { values: (row: unknown) => Promise<unknown> };
	};
	tables: Record<string, unknown>;
	pool: { query: (text: string, args: unknown[]) => Promise<unknown> };
}
async function persistedFixture() {
	const url = new URL(process.env.DATABASE_URL ?? "");
	if (
		!["localhost", "127.0.0.1"].includes(url.hostname) ||
		!/^\/ploytest(?:_[a-z0-9_]+)?$/.test(url.pathname) ||
		url.search ||
		url.hash
	) {
		throw new Error("Owned local fixture required");
	}
	const f = executionControlReceiverFixture();
	const database = (await import(
		new URL("../../db/dist/index.js", import.meta.url).href
	)) as DatabaseFixture;
	const { executionLedgerStore: store } = (await import(
		new URL(
			"../../../apps/sandbox/dist/execution-ledger-store.js",
			import.meta.url,
		).href
	)) as { executionLedgerStore: ExecutionLedgerStore };
	const { db, tables, pool } = database;
	let owned = false;
	const cleanup = async () => {
		if (!owned) {
			return;
		}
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
		await pool.query("DELETE FROM organization WHERE id=$1", [
			f.scope.organizationId,
		]);
	};
	try {
		await db.insert(tables.organization).values({
			id: f.scope.organizationId,
			name: "Owned synthetic control receiver fixture",
		});
		owned = true;
		await db.insert(tables.project).values({
			id: f.scope.projectId,
			organizationId: f.scope.organizationId,
			name: "Private control receiver",
			deploymentUrl: "control-receiver.example.test",
		});
		await db.insert(tables.trustedBackendIssuer).values(f.issuer);
		await db.insert(tables.sandbox).values({
			id: f.attempt().sandboxId,
			organizationId: f.scope.organizationId,
			projectId: f.scope.projectId,
			externalId: f.attempt().physicalSandboxId,
			volumeName: "fixture",
			image: "fixture",
		});
		await db.insert(tables.executionAllocation).values({
			...f.allocation,
			originalExecutionExpiresAt: new Date(
				f.allocation.originalExecutionExpiresAt,
			),
		});
		await db.insert(tables.executionAttempt).values(f.attempt());
		return { ...f, options: { ...f.options, store }, cleanup, store, pool };
	} catch (error) {
		await cleanup();
		throw error;
	}
}
async function actualClaimAndReopen() {
	const f = await persistedFixture();
	try {
		const receipt = await claimExecutionControl(f.request, f.options);
		const row = await f.store.attempt(f.scope, f.request.assertion.attemptId);
		expect(row?.casRevision).toBe(receipt.claimCasRevision);
		expect(row?.journal.controlClaims).toHaveLength(1);
		expect(row?.journal.controlClaims?.[0]).toHaveProperty(
			"executionAssertionHash",
			executionCanonicalHash(
				"execution-control-assertion",
				f.request.assertion,
			),
		);
		expect(row?.journal.controlClaims?.[0].requestHash).toBe(
			f.request.assertion.requestHash,
		);
		expect(row?.journal.slots["application-bootstrap"]?.state).toBe("intent");
		expect((await f.store.allocation(f.scope))?.status).toBe("held");
		await expect(
			claimExecutionControl(f.request, { ...f.options }),
		).rejects.toThrow("EXECUTION_CONTROL_CLAIM_UNAVAILABLE");
		expect(
			(await f.store.attempt(f.scope, f.request.assertion.attemptId))?.journal
				.controlClaims,
		).toHaveLength(1);
	} finally {
		await f.cleanup();
	}
}
async function actualConcurrentClaim() {
	const f = await persistedFixture();
	try {
		const result = await Promise.allSettled([
			claimExecutionControl(f.request, f.options),
			claimExecutionControl(f.request, f.options),
		]);
		expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(
			(await f.store.attempt(f.scope, f.request.assertion.attemptId))?.journal
				.controlClaims,
		).toHaveLength(1);
	} finally {
		await f.cleanup();
	}
}
describe.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"ACTUAL owned PostgreSQL authenticated control intent receiver",
	() => {
		it(
			"commits scoped intent and its allocation hold durably; restart/retry cannot replay",
			actualClaimAndReopen,
		);
		it(
			"serializes concurrent receiver instances into exactly one durable claim",
			actualConcurrentClaim,
		);
	},
);
async function actualImmutableAssertionBirth(legacy: boolean) {
	const f = await persistedFixture();
	try {
		await claimExecutionControl(f.request, f.options);
		const id = f.request.assertion.attemptId;
		let before = (await f.store.attempt(f.scope, id))!;
		expect(before.journal.controlClaims?.[0].executionAssertionHash).toBe(
			executionCanonicalHash(
				"execution-control-assertion",
				f.request.assertion,
			),
		);
		if (legacy) {
			const journal = structuredClone(before.journal);
			delete journal.controlClaims![0].executionAssertionHash;
			await f.pool.query(
				"UPDATE execution_attempt SET journal=$1::jsonb WHERE id=$2 AND organization_id=$3 AND project_id=$4",
				[
					JSON.stringify(journal),
					id,
					f.scope.organizationId,
					f.scope.projectId,
				],
			);
			before = (await f.store.attempt(f.scope, id))!;
			expect(before.journal.controlClaims?.[0]).not.toHaveProperty(
				"executionAssertionHash",
			);
		}
		for (const change of legacy ? ["backfill"] : ["drop", "change"]) {
			await f.store.withAllocationLock(f.scope, async () => {
				const next = structuredClone(before);
				next.casRevision++;
				if (change === "drop") {
					delete next.journal.controlClaims![0].executionAssertionHash;
				} else {
					next.journal.controlClaims![0].executionAssertionHash = "f".repeat(
						64,
					);
				}
				await expect(
					f.store.updateAttempt(f.scope, before.casRevision, next),
				).rejects.toThrow("EXECUTION_CONTROL_CLAIM_CONFLICT");
			});
			expect(await f.store.attempt(f.scope, id)).toEqual(before);
		}
	} finally {
		await f.cleanup();
	}
}

it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"ACTUAL PostgreSQL never drops or replaces NEW-birth full signed assertion provenance",
	() => actualImmutableAssertionBirth(false),
);
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"ACTUAL PostgreSQL reads hashless legacy metadata but never backfills provenance",
	() => actualImmutableAssertionBirth(true),
);
