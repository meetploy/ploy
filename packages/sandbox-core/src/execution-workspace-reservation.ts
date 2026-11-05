import { randomUUID } from "node:crypto";

import { z } from "zod";

import { deriveInitialExecutionAdmission } from "./execution-admission.js";
import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
} from "./execution-authority.js";
import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionAttemptMatchesAllocation,
	trustedExecutionIssuerSchema,
	PRIVATE_EXECUTION_SANDBOX_PREFIX,
} from "./execution-ledger.js";
import { ExecutionProofClient } from "./execution-proof-client.js";
import { executionRegistrationPublicTrust } from "./execution-registration.js";
import { deriveWorkspaceRecoveryExecutionAdmission } from "./execution-workspace-admission.js";

import type {
	ExecutionLedgerStore,
	ExecutionLedgerScope,
	TrustedExecutionIssuer,
} from "./execution-ledger.js";
import type { ExecutionProofClientOptions } from "./execution-proof-client.js";

const planSchema = z
	.object({
		provider: z.literal("boat"),
		image: z.string().min(1).max(4096),
		platformControllerSha256: z.string().regex(/^[a-f0-9]{64}$/),
		configurationPolicyRevision: z
			.number()
			.int()
			.positive()
			.max(Number.MAX_SAFE_INTEGER),
		policyPublicationHash: z.string().regex(/^[a-f0-9]{64}$/),
	})
	.strict();
export interface ExecutionWorkspaceReservationOptions {
	store: ExecutionLedgerStore;
	/** Operator-owned configuration and platform-request signer, NEVER caller JSON/worker callbacks. */
	loadPlan: (
		issuer: TrustedExecutionIssuer,
	) => Promise<z.infer<typeof planSchema> | null>;
	loadRequestSigner: (
		issuer: TrustedExecutionIssuer,
	) => Promise<ExecutionProofClientOptions["requestSigner"] | null>;
	transport?: typeof fetch;
	clock?: () => number;
	monotonic?: () => number;
}
function unavailable(): never {
	throw new ExecutionAuthorityError(
		"EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE",
	);
}
/** Private metadata reservation only. No provider, Root, agent, credential, wake/create or effect permit is available to this function. */
export async function reserveWorkspaceRecovery(
	rawDescriptor: unknown,
	expectedAllocationCasRevision: number,
	options: ExecutionWorkspaceReservationOptions,
) {
	const clock = options.clock ?? Date.now,
		monotonic = options.monotonic ?? (() => performance.now());
	const wallStart = clock(),
		started = monotonic();
	const abort = new AbortController();
	let closed = false,
		timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const derived = deriveWorkspaceRecoveryExecutionAdmission(rawDescriptor),
			subject = derived.subject,
			descriptor = derived.descriptor;
		const original = deriveInitialExecutionAdmission(descriptor.initial);
		if (
			!Number.isSafeInteger(expectedAllocationCasRevision) ||
			expectedAllocationCasRevision < 1
		) {
			return unavailable();
		}
		const scope: ExecutionLedgerScope = {
			organizationId: subject.organizationId,
			projectId: subject.projectId,
			allocationId: subject.allocationId,
		};
		const deadline = Math.min(wallStart + 30000, subject.executionExpiresAt),
			budget = deadline - wallStart;
		let authorityExpiresAt = deadline;
		const check = () => {
			const wall = clock(),
				mono = monotonic(),
				elapsed = mono - started;
			if (
				closed ||
				!Number.isSafeInteger(wallStart) ||
				!Number.isSafeInteger(wall) ||
				!Number.isFinite(started) ||
				!Number.isFinite(mono) ||
				wall < wallStart ||
				elapsed < 0 ||
				elapsed >= budget ||
				wall >= Math.min(deadline, authorityExpiresAt)
			) {
				closed = true;
				abort.abort();
				return unavailable();
			}
		};
		const lock = options.store.assertAllocationLock;
		if (!lock) {
			return unavailable();
		}
		const assertLock = () => {
			check();
			Reflect.apply(lock, options.store, [scope]);
			check();
		};
		check();
		const operation = options.store.withAllocationLock(scope, async () => {
			const readIssuer = async () => {
				assertLock();
				const raw = await options.store.issuer(
					scope.organizationId,
					scope.projectId,
					subject.allocationIssuerId,
				);
				assertLock();
				if (!raw) {
					return unavailable();
				}
				const issuer = trustedExecutionIssuerSchema.parse(raw);
				if (issuer.status !== "active") {
					return unavailable();
				}
				return issuer;
			};
			const readState = async () => {
				assertLock();
				const rawParent = await options.store.allocation(scope);
				assertLock();
				if (!rawParent) {
					return unavailable();
				}
				const parent = executionAllocationRecordSchema.parse(rawParent);
				if (
					!executionSignedBytes(parent.binding.initial).equals(
						executionSignedBytes(original.subject),
					)
				) {
					return unavailable();
				}
				if (
					parent.casRevision !== expectedAllocationCasRevision ||
					parent.status !== "open" ||
					parent.currentAttemptId !== descriptor.predecessor.attemptId ||
					parent.originalExecutionExpiresAt !== subject.executionExpiresAt ||
					parent.originalExecutionExpiresAt <= clock()
				) {
					return unavailable();
				}
				const rawPrevious = await options.store.attempt(
					scope,
					parent.currentAttemptId,
				);
				assertLock();
				if (!rawPrevious) {
					return unavailable();
				}
				const previous = executionAttemptRecordSchema.parse(rawPrevious),
					erase = previous.journal.slots.erase;
				if (
					!executionAttemptMatchesAllocation(parent, previous) ||
					previous.active ||
					previous.status !== "erased" ||
					previous.epoch !== descriptor.predecessor.epoch ||
					previous.bootId !== descriptor.predecessor.bootId ||
					erase?.state !== "committed" ||
					erase.receiptId !== descriptor.predecessor.erasureReceiptId ||
					!erase.evidenceHash ||
					!erase.completedAt ||
					erase.completedAt > clock()
				) {
					return unavailable();
				}
				return { parent, previous };
			};
			const issuer = await readIssuer(),
				state = await readState();
			const issuerHash = executionCanonicalHash(
					"workspace-reservation-issuer",
					issuer,
				),
				stateHash = executionCanonicalHash(
					"workspace-reservation-state",
					state,
				);
			const signer = await options.loadRequestSigner(issuer);
			assertLock();
			const rawPlan = await options.loadPlan(issuer);
			assertLock();
			if (!signer || !rawPlan) {
				return unavailable();
			}
			const plan = planSchema.parse(rawPlan);
			const client = new ExecutionProofClient({
				origin: issuer.publicMetadata.backendOrigin,
				requestSigner: signer,
				readCurrentTrust: async () =>
					executionRegistrationPublicTrust(await readIssuer()),
				clock,
				transport: async (url, init) => {
					assertLock();
					const response = await (options.transport ?? fetch)(url, {
						...init,
						signal: init?.signal
							? AbortSignal.any([abort.signal, init.signal])
							: abort.signal,
					});
					assertLock();
					return response;
				},
			});
			const proof = await client.request("recovery-admission", subject);
			assertLock();
			if (
				proof.action !== "recovery-admission" ||
				!executionSignedBytes(proof.subject).equals(
					executionSignedBytes(subject),
				) ||
				proof.proof.configurationPolicyRevision !==
					plan.configurationPolicyRevision ||
				proof.proof.policyPublicationHash !== plan.policyPublicationHash
			) {
				return unavailable();
			}
			authorityExpiresAt = Math.min(authorityExpiresAt, proof.expiresAt);
			assertLock();
			const currentIssuer = await readIssuer(),
				currentState = await readState();
			if (
				executionCanonicalHash(
					"workspace-reservation-issuer",
					currentIssuer,
				) !== issuerHash ||
				executionCanonicalHash("workspace-reservation-state", currentState) !==
					stateHash
			) {
				return unavailable();
			}
			const physical = PRIVATE_EXECUTION_SANDBOX_PREFIX + randomUUID(),
				sandboxId = randomUUID();
			const assignedScopeHash = executionCanonicalHash(
				"assigned-workspace-execution-scope",
				{
					source: subject,
					physical,
					platformControllerSha256: plan.platformControllerSha256,
				},
			);
			const next = executionAttemptRecordSchema.parse({
				id: subject.attemptId,
				allocationId: subject.allocationId,
				organizationId: subject.organizationId,
				projectId: subject.projectId,
				sandboxId,
				physicalSandboxId: physical,
				epoch: subject.epoch,
				bootId: subject.bootId,
				assignedScopeHash,
				requestHash: executionCanonicalHash(
					"workspace-recovery-registration",
					descriptor,
				),
				idempotencyKey: subject.committedRecoveryReceiptId,
				provider: plan.provider,
				providerHandle: null,
				active: true,
				casRevision: 1,
				status: "reserved",
				binding: {
					schemaVersion: 2,
					source: subject,
					physicalSandboxId: physical,
					assignedScopeHash,
					platformControllerSha256: plan.platformControllerSha256,
				},
				journal: {
					schemaVersion: 2,
					recoveryAdmissionV3: descriptor,
					slots: {},
					chunks: [],
				},
			});
			if (!executionAttemptMatchesAllocation(currentState.parent, next)) {
				return unavailable();
			}
			assertLock();
			await options.store.reserveNext(
				scope,
				expectedAllocationCasRevision,
				next,
				{ image: plan.image, volumeName: `workspace-recovery-${sandboxId}` },
				assertLock,
			);
			assertLock();
			return {
				allocationId: scope.allocationId,
				attemptId: next.id,
				physicalSandboxId: physical,
				reservationIntentHash: derived.reservationIntentHash,
				originalExecutionExpiresAt: subject.executionExpiresAt,
				metadataOnly: true as const,
				runtimeAvailable: false as const,
			};
		});
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(
				() => {
					closed = true;
					abort.abort();
					reject(
						new ExecutionAuthorityError(
							"EXECUTION_WORKSPACE_RESERVATION_UNAVAILABLE",
						),
					);
				},
				Math.max(
					0,
					Math.min(deadline - clock(), budget - (monotonic() - started)),
				),
			);
		});
		const result = await Promise.race([operation, timeout]);
		check();
		return result;
	} catch {
		closed = true;
		abort.abort();
		return unavailable();
	} finally {
		closed = true;
		abort.abort();
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}
