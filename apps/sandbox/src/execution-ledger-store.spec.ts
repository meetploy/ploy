import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { beforeAll, afterAll, describe, expect, it } from "vitest";

import { db, pool, tables } from "@meetploy/db";
import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	PRIVATE_EXECUTION_SANDBOX_PREFIX,
	initialAdmissionSubjectSchema,
} from "@meetploy/sandbox-core";

import { executionLedgerStore as store } from "./execution-ledger-store.js";

import type { ExecutionProofVerificationContext } from "@meetploy/sandbox-core";

const enabled = process.env.PLOY_EXECUTION_LEDGER_PG_TEST === "1";
const prefix = `execution-store-${randomUUID()}`;
const org = `${prefix}-org`,
	project = `${prefix}-project`,
	issuer = `${prefix}-issuer`;
const scope = {
	organizationId: org,
	projectId: project,
	allocationId: `${prefix}-allocation`,
};
function fixture() {
	const vector = JSON.parse(
		readFileSync(
			new URL(
				"../../../packages/sandbox-core/src/execution-proof.vectors.json",
				import.meta.url,
			),
			"utf8",
		),
	) as {
		context: ExecutionProofVerificationContext;
		requests: { initial: { subject: unknown } };
	};
	const initial = initialAdmissionSubjectSchema.parse({
		...initialAdmissionSubjectSchema.parse(vector.requests.initial.subject),
		organizationId: org,
		projectId: project,
		allocationIssuerId: issuer,
		allocationId: scope.allocationId,
		executionExpiresAt: Date.now() + 600000,
		attemptId: `${prefix}-attempt`,
		taskId: `${prefix}-task`,
	});
	const parent = executionAllocationRecordSchema.parse({
		id: scope.allocationId,
		issuerId: issuer,
		organizationId: org,
		projectId: project,
		trustedBackendOwnerId: initial.trustedBackendOwnerId,
		taskOwnerId: initial.taskOwnerId,
		tenantId: initial.tenantId,
		taskId: initial.taskId,
		logicalSandboxId: `${prefix}-logical`,
		issuerRevisionAtAdmission: 1,
		issuerKeyRevisionAtAdmission: 1,
		parentContentHash: initial.parentContentHash,
		parentContentRevision: 1,
		binding: {
			schemaVersion: 2,
			initial,
			logicalSandboxId: `${prefix}-logical`,
			issuerRevisionAtAdmission: 1,
			issuerKeyRevisionAtAdmission: 1,
		},
		originalExecutionExpiresAt: initial.executionExpiresAt,
		currentAttemptId: initial.attemptId,
		casRevision: 1,
		status: "open",
	});
	const physical = PRIVATE_EXECUTION_SANDBOX_PREFIX + randomUUID();
	const attempt = executionAttemptRecordSchema.parse({
		id: initial.attemptId,
		allocationId: parent.id,
		organizationId: org,
		projectId: project,
		sandboxId: `${prefix}-sandbox`,
		physicalSandboxId: physical,
		epoch: 1,
		bootId: initial.bootId,
		assignedScopeHash: "a".repeat(64),
		requestHash: "b".repeat(64),
		idempotencyKey: "initial-registration",
		provider: "fixture",
		providerHandle: null,
		active: true,
		casRevision: 1,
		status: "reserved",
		binding: {
			schemaVersion: 2,
			source: initial,
			physicalSandboxId: physical,
			assignedScopeHash: "a".repeat(64),
			platformControllerSha256: "c".repeat(64),
		},
		journal: { schemaVersion: 2, slots: {}, chunks: [] },
	});
	return { vector, initial, parent, attempt };
}
const value = fixture();
let seeded = false;
async function prepare() {
	const url = new URL(process.env.DATABASE_URL ?? "");
	if (
		!["127.0.0.1", "localhost"].includes(url.hostname) ||
		!/^[/]ploytest(?:_[a-z0-9_]+)?$/.test(url.pathname) ||
		url.search ||
		url.hash
	) {
		throw new Error("Owned local fixture required");
	}
	seeded = true;
	await db.insert(tables.organization).values({
		id: org,
		name: "Synthetic metadata store fixture NOT enrollment",
	});
	await db.insert(tables.project).values({
		id: project,
		organizationId: org,
		name: "Metadata store fixture",
		deploymentUrl: `${prefix}.example.test`,
	});
	const keys = value.vector.context.keys.map((key) => ({
		...key,
		organizationId: org,
		projectId: project,
		issuerId: key.role === "backend-response" ? issuer : key.issuerId,
	}));
	const backend = keys.find((key) => key.role === "backend-response")!;
	await db.insert(tables.trustedBackendIssuer).values({
		id: issuer,
		organizationId: org,
		projectId: project,
		trustedBackendOwnerId: value.initial.trustedBackendOwnerId,
		backendPrincipalId: value.initial.backendPrincipalId,
		backendDeploymentId: backend.backendDeploymentId,
		issuerRevision: 1,
		keyRevision: 1,
		publicKey: backend.publicKey,
		certifiedResourceOwnerScopeHash: backend.delegationHash,
		status: "active",
		publicMetadata: {
			schemaVersion: 2,
			backendOrigin: "https://synthetic-fixture.invalid",
			delegationHash: backend.delegationHash,
			keys,
			requestKeyId: "platform-request",
			requestPrivateKeyRef: "fixture-keyref-NO-PRIVATE-KEY",
		},
	});
}
async function cleanup() {
	if (!seeded) {
		return;
	}
	for (const table of [
		"execution_attempt",
		"execution_allocation",
		"trusted_backend_issuer",
		"sandbox",
		"project",
	]) {
		await pool.query(`DELETE FROM ${table} WHERE organization_id=$1`, [org]);
	}
	await pool.query("DELETE FROM organization WHERE id=$1", [org]);
}
async function immutableReserve() {
	await expect(
		store.reserveInitial(value.parent, value.attempt, {
			image: "fixture",
			volumeName: "fixture",
		}),
	).rejects.toThrow();
	await store.withAllocationLock(scope, () =>
		store.reserveInitial(value.parent, value.attempt, {
			image: "fixture",
			volumeName: "fixture",
		}),
	);
	await store.withAllocationLock(scope, () =>
		store.reserveInitial(value.parent, value.attempt, {
			image: "fixture",
			volumeName: "fixture",
		}),
	);
	expect((await store.attempt(scope, value.attempt.id))?.status).toBe(
		"reserved",
	);
	expect(
		await store.allocation({ ...scope, projectId: "another-project" }),
	).toBeNull();
}
async function unknownHoldAndCas() {
	const current = (await store.attempt(scope, value.attempt.id))!;
	const next = executionAttemptRecordSchema.parse({
		...current,
		casRevision: 2,
		status: "unknown",
		journal: {
			...current.journal,
			slots: {
				create: {
					requestHash: "d".repeat(64),
					idempotencyKey: "provider-create",
					state: "unknown",
				},
			},
		},
	});
	await store.withAllocationLock(scope, () =>
		store.updateAttempt(scope, 1, next),
	);
	expect((await store.allocation(scope))?.status).toBe("held");
	await expect(
		store.withAllocationLock(scope, () => store.updateAttempt(scope, 1, next)),
	).rejects.toThrow("CAS_CONFLICT");
	const replay = executionAttemptRecordSchema.parse({
		...next,
		casRevision: 3,
		journal: {
			...next.journal,
			slots: { create: { ...next.journal.slots.create!, state: "intent" } },
		},
	});
	await expect(
		store.withAllocationLock(scope, () =>
			store.updateAttempt(scope, 2, replay),
		),
	).rejects.toThrow();
	const renewed = executionAttemptRecordSchema.parse({
		...next,
		casRevision: 3,
		binding: {
			...next.binding,
			source: {
				...next.binding.source,
				executionExpiresAt: next.binding.source.executionExpiresAt + 1,
			},
		},
	});
	await expect(
		store.withAllocationLock(scope, () =>
			store.updateAttempt(scope, 2, renewed),
		),
	).rejects.toThrow();
}
function tests() {
	beforeAll(prepare);
	afterAll(cleanup);
	it(
		"serializes concurrent processes through the actual PG session advisory lock",
		allocationLockContention,
	);
	it(
		"requires a real allocation lock and preserves immutable idempotent reservation scope",
		immutableReserve,
	);
	it(
		"durably holds unknown outcomes and rejects stale CAS/replay/deadline renewal",
		unknownHoldAndCas,
	);
	it(
		"rejects changed initial request/physical mapping/image while preserving exact unknown retries",
		rejectInitialBodyDrift,
	);
}
describe.skipIf(!enabled)(
	"actual owned PG ledger persistence only: NO source authorization or provider calls",
	tests,
);
async function allocationLockContention() {
	let release!: () => void;
	let entered!: () => void;
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	const ready = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const first = store.withAllocationLock(scope, async () => {
		entered();
		await hold;
	});
	await ready;
	try {
		await expect(
			store.withAllocationLock(scope, async () => undefined),
		).rejects.toThrow("EXECUTION_LEDGER_BUSY");
	} finally {
		release();
		await first;
	}
}
async function rejectInitialBodyDrift() {
	const physical = PRIVATE_EXECUTION_SANDBOX_PREFIX + randomUUID();
	const variants = [
		{ ...value.attempt, requestHash: "f".repeat(64) },
		{ ...value.attempt, idempotencyKey: "different-initial-key" },
		{ ...value.attempt, sandboxId: `${prefix}-different-sandbox` },
		{
			...value.attempt,
			physicalSandboxId: physical,
			binding: { ...value.attempt.binding, physicalSandboxId: physical },
		},
		{ ...value.attempt, provider: "different-provider" },
		{
			...value.attempt,
			binding: {
				...value.attempt.binding,
				platformControllerSha256: "f".repeat(64),
			},
		},
	];
	for (const candidate of variants) {
		await expect(
			store.withAllocationLock(scope, () =>
				store.reserveInitial(
					value.parent,
					executionAttemptRecordSchema.parse(candidate),
					{ image: "fixture", volumeName: "fixture" },
				),
			),
		).rejects.toThrow("EXECUTION_LEDGER_CONFLICT");
	}
	await expect(
		store.withAllocationLock(scope, () =>
			store.reserveInitial(value.parent, value.attempt, {
				image: "different-image",
				volumeName: "fixture",
			}),
		),
	).rejects.toThrow("EXECUTION_LEDGER_CONFLICT");
	await expect(
		store.withAllocationLock(scope, () =>
			store.reserveInitial(value.parent, value.attempt, {
				image: "fixture",
				volumeName: "different-volume",
			}),
		),
	).rejects.toThrow("EXECUTION_LEDGER_CONFLICT");
	await store.withAllocationLock(scope, () =>
		store.reserveInitial(value.parent, value.attempt, {
			image: "fixture",
			volumeName: "fixture",
		}),
	);
	expect((await store.attempt(scope, value.attempt.id))?.status).toBe(
		"unknown",
	);
	expect((await store.allocation(scope))?.status).toBe("held");
}
