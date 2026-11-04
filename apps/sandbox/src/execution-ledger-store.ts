import { AsyncLocalStorage } from "node:async_hooks";

import { drizzle } from "drizzle-orm/node-postgres";

import { db, pool, relations, sql, tables, SandboxStatus } from "@meetploy/db";
import { readResourceOwnerDatabaseSnapshot } from "@meetploy/db/resource-owner-scope";
import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	trustedExecutionIssuerSchema,
	executionAttemptMatchesAllocation,
	assertExecutionControlClaimsTransition,
	assertExecutionWorkspaceRecoveryBinding,
} from "@meetploy/sandbox-core";
import {
	assertExecutionInitialJournalTransition,
	initialLifecycleHoldsAllocation,
	initialLifecycleTeardownConfirmed,
} from "@meetploy/sandbox-core/initial-journal";
import {
	assertRootTransportTransition,
	rootTransportHoldsAllocation,
} from "@meetploy/sandbox-core/private-root-custody";
import { assertCurrentResourceOwnerIssuer } from "@meetploy/sandbox-core/resource-owner";

import { scopedRequestSignerForIssuer } from "./execution-request-signer-issuer.js";

import type { ResourceOwnerDatabaseClient } from "@meetploy/db/resource-owner-scope";
import type {
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
	ExecutionLedgerScope,
	ExecutionLedgerStore,
} from "@meetploy/sandbox-core";

type Database = Omit<typeof db, "$client">;
interface LockedContext {
	database: Database;
	scope: ExecutionLedgerScope;
	lost: boolean;
	closed: boolean;
	client: ResourceOwnerDatabaseClient;
}
const current = new AsyncLocalStorage<LockedContext>();
function failure(code = "EXECUTION_LEDGER_INVALID"): never {
	throw new ExecutionAuthorityError(code);
}
function database(): Database {
	const context = current.getStore();
	if (context?.closed) {
		return failure("EXECUTION_LEDGER_LOCK_CLOSED");
	}
	if (context?.lost) {
		return failure("EXECUTION_LEDGER_UNCERTAIN");
	}
	return context?.database ?? db;
}
function locked(scope: ExecutionLedgerScope): void {
	const context = current.getStore();
	if (context?.closed) {
		failure("EXECUTION_LEDGER_LOCK_CLOSED");
	}
	if (
		!context ||
		context.lost ||
		context.scope.allocationId !== scope.allocationId ||
		context.scope.organizationId !== scope.organizationId ||
		context.scope.projectId !== scope.projectId
	) {
		failure();
	}
}
function fromAllocation(
	row: typeof tables.executionAllocation.$inferSelect,
): ExecutionAllocationRecord {
	const {
		createdAt: _createdAt,
		updatedAt: _updatedAt,
		originalExecutionExpiresAt,
		...value
	} = row;
	return executionAllocationRecordSchema.parse({
		...value,
		originalExecutionExpiresAt: originalExecutionExpiresAt.getTime(),
	});
}
function fromAttempt(
	row: typeof tables.executionAttempt.$inferSelect,
): ExecutionAttemptRecord {
	const { createdAt: _createdAt, updatedAt: _updatedAt, ...value } = row;
	return executionAttemptRecordSchema.parse(value);
}
function scopeFor(allocation: ExecutionAllocationRecord): ExecutionLedgerScope {
	return {
		organizationId: allocation.organizationId,
		projectId: allocation.projectId,
		allocationId: allocation.id,
	};
}
function attemptMatches(
	allocation: ExecutionAllocationRecord,
	attempt: ExecutionAttemptRecord,
): void {
	if (!executionAttemptMatchesAllocation(allocation, attempt)) {
		failure();
	}
}
async function issuer(
	organizationId: string,
	projectId: string,
	issuerId: string,
) {
	const row = await database().query.trustedBackendIssuer.findFirst({
		where: { id: issuerId, organizationId, projectId },
	});
	database();
	if (!row) {
		return null;
	}
	const { createdAt: _createdAt, updatedAt: _updatedAt, ...value } = row;
	return trustedExecutionIssuerSchema.parse(value);
}
async function allocation(scope: ExecutionLedgerScope) {
	const row = await database().query.executionAllocation.findFirst({
		where: {
			id: scope.allocationId,
			organizationId: scope.organizationId,
			projectId: scope.projectId,
		},
	});
	database();
	return row ? fromAllocation(row) : null;
}
async function attempt(scope: ExecutionLedgerScope, attemptId: string) {
	const row = await database().query.executionAttempt.findFirst({
		where: {
			id: attemptId,
			allocationId: scope.allocationId,
			organizationId: scope.organizationId,
			projectId: scope.projectId,
		},
	});
	database();
	return row ? fromAttempt(row) : null;
}
async function insertAttempt(
	tx: Database,
	value: ExecutionAttemptRecord,
	sandbox: { image: string; volumeName: string },
) {
	await tx.insert(tables.sandbox).values({
		id: value.sandboxId,
		organizationId: value.organizationId,
		projectId: value.projectId,
		externalId: value.physicalSandboxId,
		status: SandboxStatus.PROVISIONING,
		volumeName: sandbox.volumeName,
		image: sandbox.image,
		keepAlive: false,
	});
	await tx.insert(tables.executionAttempt).values(value);
}
function unchangedAttempt(
	before: ExecutionAttemptRecord,
	after: ExecutionAttemptRecord,
): void {
	if (
		executionCanonicalHash(
			"workspace-recovery-journal",
			before.journal.recoveryAdmissionV3 ?? null,
		) !==
		executionCanonicalHash(
			"workspace-recovery-journal",
			after.journal.recoveryAdmissionV3 ?? null,
		)
	) {
		failure("EXECUTION_WORKSPACE_BINDING_IMMUTABLE");
	}
	const {
		status: _oldStatus,
		active: _oldActive,
		casRevision: _oldCas,
		providerHandle: _oldHandle,
		journal: _oldJournal,
		...old
	} = before;
	const {
		status: _newStatus,
		active: _newActive,
		casRevision: _newCas,
		providerHandle: _newHandle,
		journal: _newJournal,
		...next
	} = after;
	if (
		executionCanonicalHash("attempt-immutable", old) !==
			executionCanonicalHash("attempt-immutable", next) ||
		(before.providerHandle !== null &&
			before.providerHandle !== after.providerHandle)
	) {
		failure();
	}
	if (
		before.journal.creation &&
		executionCanonicalHash(
			"execution-create-context",
			before.journal.creation,
		) !==
			executionCanonicalHash(
				"execution-create-context",
				after.journal.creation ?? null,
			)
	) {
		failure();
	}
	if (
		before.journal.controllerReadyEvidence &&
		executionCanonicalHash(
			"controller-ready-evidence",
			before.journal.controllerReadyEvidence,
		) !==
			executionCanonicalHash(
				"controller-ready-evidence",
				after.journal.controllerReadyEvidence ?? null,
			)
	) {
		failure();
	}
	assertExecutionControlClaimsTransition(
		before.journal.controlClaims ?? [],
		after.journal.controlClaims ?? [],
		before.casRevision,
		after.casRevision,
	);
	for (const [name, previous] of Object.entries(before.journal.slots)) {
		if (!previous) {
			continue;
		}
		const nextSlot =
			after.journal.slots[name as keyof typeof after.journal.slots];
		if (
			!nextSlot ||
			previous.requestHash !== nextSlot.requestHash ||
			previous.idempotencyKey !== nextSlot.idempotencyKey ||
			(previous.providerOperationId !== undefined &&
				previous.providerOperationId !== nextSlot.providerOperationId) ||
			(previous.acceptedAt !== undefined &&
				previous.acceptedAt !== nextSlot.acceptedAt) ||
			(previous.state === "committed" &&
				executionCanonicalHash("journal-slot", previous) !==
					executionCanonicalHash("journal-slot", nextSlot)) ||
			(previous.state === "unknown" && nextSlot.state === "intent")
		) {
			failure();
		}
	}
	for (const previous of before.journal.chunks) {
		const nextChunk = after.journal.chunks.find(
			(chunk) => chunk.index === previous.index,
		);
		if (
			!nextChunk ||
			executionCanonicalHash("chunk-journal", previous) !==
				executionCanonicalHash("chunk-journal", nextChunk)
		) {
			failure();
		}
	}
	assertRootTransportTransition(
		before.journal.rootTransport,
		after.journal.rootTransport,
	);
	assertExecutionInitialJournalTransition(before, after);
}

/** No enrollment method, no remote effects, no implicit cleanup and no permission booleans. */
export const executionLedgerStore: ExecutionLedgerStore & {
	assertResourceOwnerGrant: typeof assertCurrentExecutionResourceOwnerGrant;
} = {
	assertAllocationLock: locked,
	issuer,
	assertResourceOwnerGrant: assertCurrentExecutionResourceOwnerGrant,
	allocation,
	attempt,
	async withAllocationLock(scope, run) {
		if (current.getStore()) {
			return failure();
		}
		const client = await pool.connect();
		const context: LockedContext = {
			client,
			database: drizzle({ client, relations }),
			scope: Object.freeze({ ...scope }),
			lost: false,
			closed: false,
		};
		const key = JSON.stringify([
			"profile-free-execution-v2",
			context.scope.organizationId,
			context.scope.projectId,
			context.scope.allocationId,
		]);
		let acquired = false;
		let discard = false;
		let value: Awaited<ReturnType<typeof run>>;
		const lost = () => {
			context.lost = true;
		};
		client.on("error", lost);
		client.on("end", lost);
		try {
			const result = await client.query<{ locked: boolean }>(
				"SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked",
				[key],
			);
			acquired = result.rows[0]?.locked;
			if (!acquired) {
				return failure("EXECUTION_LEDGER_BUSY");
			}
			value = await current.run(context, run);
			if (context.lost) {
				return failure("EXECUTION_LEDGER_UNCERTAIN");
			}
		} finally {
			context.closed = true;
			if (acquired) {
				try {
					const result = await client.query<{ unlocked: boolean }>(
						"SELECT pg_advisory_unlock(hashtextextended($1,0)) AS unlocked",
						[key],
					);
					discard = !result.rows[0]?.unlocked;
				} catch {
					discard = true;
				}
			}
			client.removeListener("error", lost);
			client.removeListener("end", lost);
			client.release(discard || context.lost);
		}
		if (discard || context.lost) {
			return failure("EXECUTION_LEDGER_UNCERTAIN");
		}
		return value;
	},
	async reserveInitial(rawAllocation, rawAttempt, sandbox) {
		const value = executionAllocationRecordSchema.parse(rawAllocation);
		const first = executionAttemptRecordSchema.parse(rawAttempt);
		const scope = scopeFor(value);
		locked(scope);
		attemptMatches(value, first);
		if (
			value.currentAttemptId !== first.id ||
			first.epoch !== 1 ||
			first.status !== "reserved" ||
			!first.active
		) {
			failure();
		}
		await database().transaction(async (tx) => {
			await tx.execute(
				sql`SELECT id FROM trusted_backend_issuer WHERE id=${value.issuerId} AND organization_id=${value.organizationId} AND project_id=${value.projectId} FOR SHARE`,
			);
			const row = await tx.query.trustedBackendIssuer.findFirst({
				where: {
					id: value.issuerId,
					organizationId: value.organizationId,
					projectId: value.projectId,
				},
			});
			if (row) {
				const {
					createdAt: _createdAt,
					updatedAt: _updatedAt,
					...metadata
				} = row;
				await tx.execute(
					sql`SELECT project_id FROM sandbox_project_policy WHERE organization_id=${value.organizationId} AND project_id=${value.projectId} FOR SHARE`,
				);
				await tx.execute(
					sql`SELECT m.id FROM user_organization m JOIN sandbox_project_policy p ON p.organization_id=m.organization_id AND p.provenance #>> '{executionResourceOwnerGrant,approvedBy,membershipId}'=m.id WHERE p.organization_id=${value.organizationId} AND p.project_id=${value.projectId} FOR SHARE OF m`,
				);
				await currentResourceOwnerGrant(metadata);
			}
			if (
				!row ||
				row.status !== "active" ||
				row.issuerRevision !== value.issuerRevisionAtAdmission ||
				row.keyRevision !== value.issuerKeyRevisionAtAdmission ||
				row.trustedBackendOwnerId !== value.trustedBackendOwnerId ||
				row.backendPrincipalId !== value.binding.initial.backendPrincipalId
			) {
				failure();
			}
			const existing = await tx.query.executionAllocation.findFirst({
				where: { id: value.id },
			});
			if (existing) {
				const old = fromAllocation(existing);
				if (
					executionCanonicalHash("allocation-binding", old.binding) !==
						executionCanonicalHash("allocation-binding", value.binding) ||
					old.organizationId !== value.organizationId ||
					old.projectId !== value.projectId
				) {
					failure("EXECUTION_LEDGER_CONFLICT");
				}
				const attemptRow = await tx.query.executionAttempt.findFirst({
					where: {
						id: first.id,
						allocationId: value.id,
						organizationId: value.organizationId,
						projectId: value.projectId,
					},
				});
				if (
					!attemptRow ||
					immutableAttemptHash(fromAttempt(attemptRow)) !==
						immutableAttemptHash(first)
				) {
					failure("EXECUTION_LEDGER_CONFLICT");
				}
				const sandboxRow = await tx.query.sandbox.findFirst({
					where: {
						id: first.sandboxId,
						organizationId: value.organizationId,
						projectId: value.projectId,
						externalId: first.physicalSandboxId,
					},
				});
				if (
					!sandboxRow ||
					sandboxRow.image !== sandbox.image ||
					sandboxRow.volumeName !== sandbox.volumeName
				) {
					failure("EXECUTION_LEDGER_CONFLICT");
				}
				return;
			}
			await tx.insert(tables.executionAllocation).values({
				...value,
				originalExecutionExpiresAt: new Date(value.originalExecutionExpiresAt),
			});
			await insertAttempt(tx, first, sandbox);
		});
	},
	async reserveNext(
		scope,
		expectedCasRevision,
		rawAttempt,
		sandbox,
		assertAdmissionFresh,
	) {
		const check = () => {
			locked(scope);
			assertAdmissionFresh?.();
			locked(scope);
		};
		check();
		const next = executionAttemptRecordSchema.parse(rawAttempt);
		assertExecutionWorkspaceRecoveryBinding(next);
		if (!next.journal.recoveryAdmissionV3) {
			failure("EXECUTION_WORKSPACE_BINDING_REQUIRED");
		}
		await database().transaction(async (tx) => {
			check();
			await tx.execute(
				sql`SELECT id FROM execution_allocation WHERE id=${scope.allocationId} AND organization_id=${scope.organizationId} AND project_id=${scope.projectId} FOR UPDATE`,
			);
			check();
			const row = await tx.query.executionAllocation.findFirst({
				where: {
					id: scope.allocationId,
					organizationId: scope.organizationId,
					projectId: scope.projectId,
				},
			});
			check();
			if (!row) {
				failure();
			}
			const parent = fromAllocation(row);
			attemptMatches(parent, next);
			if (
				parent.casRevision !== expectedCasRevision ||
				parent.status !== "open" ||
				!parent.currentAttemptId ||
				parent.originalExecutionExpiresAt <= Date.now() ||
				next.status !== "reserved" ||
				!next.active
			) {
				failure("EXECUTION_LEDGER_CAS_CONFLICT");
			}
			const previousRow = await tx.query.executionAttempt.findFirst({
				where: {
					id: parent.currentAttemptId,
					allocationId: parent.id,
					organizationId: scope.organizationId,
					projectId: scope.projectId,
				},
			});
			check();
			if (!previousRow) {
				failure();
			}
			const previous = fromAttempt(previousRow),
				erase = previous.journal.slots.erase,
				source = next.binding.source;
			if (
				!("predecessorAttemptId" in source) ||
				previous.active ||
				previous.status !== "erased" ||
				!erase ||
				erase.state !== "committed" ||
				!erase.receiptId ||
				!erase.evidenceHash ||
				!erase.completedAt ||
				next.epoch !== previous.epoch + 1 ||
				next.bootId === previous.bootId ||
				next.id === previous.id ||
				source.predecessorAttemptId !== previous.id ||
				source.predecessorEpoch !== previous.epoch ||
				source.predecessorBootId !== previous.bootId ||
				source.predecessorErasureReceiptId !== erase.receiptId
			) {
				failure();
			}
			check();
			await insertAttempt(tx, next, sandbox);
			check();
			const updated = await tx
				.update(tables.executionAllocation)
				.set({
					currentAttemptId: next.id,
					casRevision: parent.casRevision + 1,
					updatedAt: new Date(),
				})
				.where(
					sql`${tables.executionAllocation.id}=${parent.id} AND ${tables.executionAllocation.casRevision}=${expectedCasRevision}`,
				)
				.returning({ id: tables.executionAllocation.id });
			check();
			if (updated.length !== 1) {
				failure("EXECUTION_LEDGER_CAS_CONFLICT");
			}
		});
		check();
	},
	async updateAttempt(
		scope,
		expectedCasRevision,
		rawAttempt,
		assertAdmissionFresh,
	) {
		locked(scope);
		assertAdmissionFresh?.();
		const next = executionAttemptRecordSchema.parse(rawAttempt);
		await database().transaction(async (tx) => {
			const row = await tx.query.executionAttempt.findFirst({
				where: {
					id: next.id,
					allocationId: scope.allocationId,
					organizationId: scope.organizationId,
					projectId: scope.projectId,
				},
			});
			assertAdmissionFresh?.();
			if (!row) {
				failure();
			}
			const parent = await tx.query.executionAllocation.findFirst({
				where: {
					id: scope.allocationId,
					organizationId: scope.organizationId,
					projectId: scope.projectId,
				},
			});
			assertAdmissionFresh?.();
			if (!parent) {
				failure();
			}
			attemptMatches(fromAllocation(parent), next);
			const before = fromAttempt(row);
			unchangedAttempt(before, next);
			if (
				before.casRevision !== expectedCasRevision ||
				next.casRevision !== expectedCasRevision + 1 ||
				(before.status === "erased" && next.status !== "erased")
			) {
				failure("EXECUTION_LEDGER_CAS_CONFLICT");
			}
			if (
				next.status === "erased" &&
				!initialLifecycleTeardownConfirmed(next)
			) {
				const erase = next.journal.slots.erase;
				if (
					!erase ||
					erase.state !== "committed" ||
					!erase.receiptId ||
					!erase.evidenceHash ||
					!erase.completedAt ||
					(before.providerHandle !== null && !erase.providerOperationId)
				) {
					failure();
				}
			}
			assertAdmissionFresh?.();
			const rows = await tx
				.update(tables.executionAttempt)
				.set({
					status: next.status,
					active: next.active,
					casRevision: next.casRevision,
					providerHandle: next.providerHandle,
					journal: next.journal,
					updatedAt: new Date(),
				})
				.where(
					sql`${tables.executionAttempt.id}=${next.id} AND ${tables.executionAttempt.casRevision}=${expectedCasRevision}`,
				)
				.returning({ id: tables.executionAttempt.id });
			assertAdmissionFresh?.();
			if (rows.length !== 1) {
				failure("EXECUTION_LEDGER_CAS_CONFLICT");
			}
			await tx
				.update(tables.executionAllocation)
				.set({
					status:
						next.status === "erased"
							? "open"
							: next.status === "unknown" ||
								  next.status === "failed" ||
								  rootTransportHoldsAllocation(next.journal.rootTransport) ||
								  initialLifecycleHoldsAllocation(next) ||
								  (next.journal.controlClaims ?? []).some(
										(claim) =>
											claim.state === "intent" || claim.state === "unknown",
								  ) ||
								  Object.values(next.journal.slots).some(
										(slot) =>
											slot?.state === "unknown" || slot?.state === "intent",
								  )
								? "held"
								: "open",
					updatedAt: new Date(),
				})
				.where(
					sql`${tables.executionAllocation.id}=${scope.allocationId} AND ${tables.executionAllocation.currentAttemptId}=${next.id} AND ${tables.executionAllocation.status}<>'closed'`,
				);
			assertAdmissionFresh?.();
		});
		assertAdmissionFresh?.();
	},
};
function immutableAttemptHash(value: ExecutionAttemptRecord): string {
	const {
		status: _status,
		active: _active,
		casRevision: _cas,
		providerHandle: _handle,
		journal: _journal,
		...identity
	} = value;
	return executionCanonicalHash("attempt-immutable", identity);
}
async function currentResourceOwnerGrant(raw: unknown): Promise<void> {
	try {
		const value = trustedExecutionIssuerSchema.parse(raw);
		database();
		const client = current.getStore()?.client ?? pool;
		const facts = await readResourceOwnerDatabaseSnapshot(client, {
			organizationId: value.organizationId,
			projectId: value.projectId,
		});
		database();
		assertCurrentResourceOwnerIssuer(value, facts);
		scopedRequestSignerForIssuer(value);
	} catch {
		failure("EXECUTION_RESOURCE_OWNER_REVOKED");
	}
}
/** Growth/effect authorization only. Original read/stop/erasure authentication remains available. */
export async function assertCurrentExecutionResourceOwnerGrant(scope: {
	organizationId: string;
	projectId: string;
	issuerId: string;
}): Promise<void> {
	const value = await issuer(
		scope.organizationId,
		scope.projectId,
		scope.issuerId,
	);
	if (!value) {
		return failure("EXECUTION_RESOURCE_OWNER_REVOKED");
	}
	await currentResourceOwnerGrant(value);
}

/** Fixed real-store growth view; cleanup callers retain the authentication-only base store. */
export const executionGrowthLedgerStore: ExecutionLedgerStore = {
	...executionLedgerStore,
	issuer: async (organizationId, projectId, issuerId) => {
		const value = await issuer(organizationId, projectId, issuerId);
		if (value) {
			await currentResourceOwnerGrant(value);
		}
		return value;
	},
};
