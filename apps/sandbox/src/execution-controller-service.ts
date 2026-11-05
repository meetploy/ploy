import { createPublicKey, randomUUID } from "node:crypto";

import {
	ExecutionAuthorityError,
	ExecutionProofClient,
	executionActorSubjectSchema,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionCanonicalHash,
	parseExecutionJson,
	signControllerReadyEvidence,
	trustedExecutionIssuerSchema,
	verifyExecutionSignature,
	executionAttemptMatchesAllocation,
	assertExecutionWorkspaceRecoveryBinding,
	executionRegistrationPublicTrust,
} from "@meetploy/sandbox-core";

import {
	PrivateBoatBundledControllerRuntime,
	executionBundledControllerInstallRequestHash,
} from "./execution-bundled-controller-runtime.js";
import { executionControllerBundleMaterial } from "./execution-controller-bundle.js";
import {
	executionControllerInstallRequestHash,
	PrivateBoatExecutionControllerRuntime,
} from "./execution-controller-runtime.js";
import { executionGrowthLedgerStore } from "./execution-ledger-store.js";
import { executionOperatorConfiguration } from "./execution-operator-config.js";
import { platformSigner } from "./execution-registration.js";
import { assertNativeResourceOwnerGrowth } from "./execution-resource-owner-preflight.js";

import type { BoatRuntime } from "./boat-runtime.js";
import type { ExecutionControllerBundle } from "./execution-controller-bundle.js";
import type { ExecutionOperatorConfiguration } from "./execution-operator-config.js";
import type {
	ControllerReadyEvidence,
	ExecutionAttemptRecord,
	ExecutionLedgerScope,
	ExecutionLedgerStore,
	ExecutionProofVerificationContext,
	ExecutionRegistrationPlatformSigner,
	TrustedExecutionIssuer,
} from "@meetploy/sandbox-core";

interface Signers {
	request: ExecutionRegistrationPlatformSigner;
	evidence: ExecutionRegistrationPlatformSigner;
}
export interface PrivateExecutionControllerServiceOptions {
	store: ExecutionLedgerStore;
	runtime: Pick<BoatRuntime, "name" | "inspectState" | "writeFile" | "exec">;
	loadSigners: (issuer: TrustedExecutionIssuer) => Promise<Signers | null>;
	transport?: typeof fetch;
	clock?: () => number;
	bundledController?: {
		bundle: ExecutionControllerBundle;
		operatorConfiguration: unknown;
	};
}
function unknown(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROLLER_UNKNOWN");
}
function trust(
	issuer: TrustedExecutionIssuer,
): ExecutionProofVerificationContext {
	return {
		backendDeploymentId: issuer.backendDeploymentId,
		organizationId: issuer.organizationId,
		projectId: issuer.projectId,
		trustedBackendOwnerId: issuer.trustedBackendOwnerId,
		backendPrincipalId: issuer.backendPrincipalId,
		allocationIssuerId: issuer.id,
		delegationHash: issuer.publicMetadata.delegationHash,
		keys: issuer.publicMetadata.keys,
	};
}
function evidenceKey(
	issuer: TrustedExecutionIssuer,
	signer: ExecutionRegistrationPlatformSigner,
) {
	const keys = issuer.publicMetadata.keys.filter(
		(key) =>
			key.status === "active" &&
			key.role === "controller-evidence" &&
			key.issuerId === signer.issuerId &&
			key.keyId === signer.keyId &&
			key.keyRevision === signer.keyRevision &&
			key.registryRevision === signer.registryRevision,
	);
	if (
		keys.length !== 1 ||
		signer.privateKey.length > 4096 ||
		createPublicKey(signer.privateKey)
			.export({ type: "spki", format: "pem" })
			.toString() !== keys[0].publicKey
	) {
		return unknown();
	}
	return keys[0];
}

/** Platform allocation pipeline only; reservation proof is NOT an application/Root execution grant. */
export class PrivateExecutionControllerService {
	readonly #bundled: ReturnType<typeof bundledConfiguration> | undefined;
	public constructor(
		private readonly options: PrivateExecutionControllerServiceOptions,
	) {
		if (options.bundledController !== undefined) {
			this.#bundled = bundledConfiguration(options.bundledController);
		}
	}
	public async install(
		scope: ExecutionLedgerScope,
		attemptId: string,
	): Promise<ControllerReadyEvidence> {
		const { store } = this.options;
		const now = this.options.clock ?? Date.now;
		const assertLock = store.assertAllocationLock;
		if (!assertLock) {
			return unknown();
		}
		const assertCurrentLock = () => {
			Reflect.apply(assertLock, store, [scope]);
		};
		const result = await store.withAllocationLock(scope, async () => {
			assertCurrentLock();
			const rawAllocation = await store.allocation(scope);
			assertCurrentLock();
			const rawAttempt = await store.attempt(scope, attemptId);
			assertCurrentLock();
			if (!rawAllocation || !rawAttempt) {
				return unknown();
			}
			const allocation = executionAllocationRecordSchema.parse(rawAllocation);
			let attempt = executionAttemptRecordSchema.parse(rawAttempt);
			assertExecutionWorkspaceRecoveryBinding(attempt);
			if (!executionAttemptMatchesAllocation(allocation, attempt)) {
				return unknown();
			}
			const created = attempt.journal.slots.create;
			if (
				!attempt.providerHandle ||
				!created ||
				created.state !== "committed" ||
				!created.receiptId ||
				created.completedAt === undefined ||
				created.completedAt > now()
			) {
				return unknown();
			}
			const original = executionCanonicalHash("controller-install-record", {
				allocation: allocation.binding,
				attempt: attempt.binding,
				provider: attempt.provider,
				handle: attempt.providerHandle,
			});
			const readIssuer = async () => {
				const value = await store.issuer(
					scope.organizationId,
					scope.projectId,
					allocation.issuerId,
				);
				assertCurrentLock();
				if (!value) {
					return unknown();
				}
				const issuer = trustedExecutionIssuerSchema.parse(value);
				if (
					issuer.status !== "active" ||
					issuer.organizationId !== allocation.organizationId ||
					issuer.projectId !== allocation.projectId ||
					issuer.id !== allocation.issuerId ||
					issuer.trustedBackendOwnerId !== allocation.trustedBackendOwnerId ||
					issuer.backendPrincipalId !==
						attempt.binding.source.backendPrincipalId
				) {
					return unknown();
				}
				return issuer;
			};
			const issuer = await readIssuer();
			const issuerHash = executionCanonicalHash(
				"controller-install-issuer",
				issuer,
			);
			const signers = await this.options.loadSigners(issuer);
			assertCurrentLock();
			if (!signers) {
				return unknown();
			}
			evidenceKey(issuer, signers.evidence);
			const client = new ExecutionProofClient({
				origin: issuer.publicMetadata.backendOrigin,
				readCurrentTrust: async () => {
					const current = await readIssuer();
					if (
						executionCanonicalHash("controller-install-issuer", current) !==
						issuerHash
					) {
						return unknown();
					}
					return trust(current);
				},
				requestSigner: signers.request,
				transport: this.options.transport,
				clock: now,
			});
			const checkState = async () => {
				assertCurrentLock();
				const parentRow = await store.allocation(scope);
				assertCurrentLock();
				const attemptRow = await store.attempt(scope, attemptId);
				assertCurrentLock();
				if (!parentRow || !attemptRow) {
					return unknown();
				}
				const parent = executionAllocationRecordSchema.parse(parentRow);
				const current = executionAttemptRecordSchema.parse(attemptRow);
				assertExecutionWorkspaceRecoveryBinding(current);
				if (
					!executionAttemptMatchesAllocation(parent, current) ||
					parent.id !== scope.allocationId ||
					parent.organizationId !== scope.organizationId ||
					parent.projectId !== scope.projectId ||
					parent.currentAttemptId !== attemptId ||
					parent.casRevision !== allocation.casRevision ||
					parent.status === "closed" ||
					current.casRevision !== attempt.casRevision ||
					!current.active ||
					now() >= parent.originalExecutionExpiresAt ||
					executionCanonicalHash("controller-install-record", {
						allocation: parent.binding,
						attempt: current.binding,
						provider: current.provider,
						handle: current.providerHandle,
					}) !== original ||
					Object.entries(current.journal.slots).some(
						([stage, slot]) =>
							(slot?.state === "intent" || slot?.state === "unknown") &&
							(stage !== "controller-install" || slot.state !== "intent"),
					)
				) {
					return unknown();
				}
				const expected = attempt.journal.slots["controller-install"];
				const actual = current.journal.slots["controller-install"];
				if (
					executionCanonicalHash(
						"controller-install-slot",
						expected ?? null,
					) !==
					executionCanonicalHash("controller-install-slot", actual ?? null)
				) {
					return unknown();
				}
			};
			const guard = async () => {
				await checkState();
				const requestStartedAt = now();
				const started = performance.now();
				const subject = attempt.binding.source;
				const proof = await client.request(
					"originalAdmissionReceiptId" in subject
						? "initial-admission"
						: "recovery-admission",
					subject,
				);
				const budget = Math.min(30000, proof.expiresAt - requestStartedAt);
				const assertFresh = () => {
					const wall = now();
					const elapsed = performance.now() - started;
					if (
						!Number.isSafeInteger(wall) ||
						!Number.isSafeInteger(requestStartedAt) ||
						!Number.isFinite(elapsed) ||
						elapsed < 0 ||
						elapsed >= budget ||
						budget <= 0 ||
						wall < requestStartedAt ||
						wall < proof.issuedAt ||
						wall - requestStartedAt >= budget ||
						wall >= proof.expiresAt ||
						wall >= allocation.originalExecutionExpiresAt
					) {
						return unknown();
					}
				};
				const assertCurrent = () => {
					assertCurrentLock();
					assertFresh();
				};
				assertCurrent();
				await checkState();
				assertCurrent();
				return { assertFresh: assertCurrent, assertTime: assertFresh };
			};
			const initialAdmission = await guard();
			const bundled = this.#bundled;
			const publicBootstrap = bundled
				? {
						trust: executionRegistrationPublicTrust(issuer),
						operatorOrigin: bundled.operator.operatorOrigin,
					}
				: undefined;
			const bundledHash = bundled
				? executionBundledControllerInstallRequestHash(
						allocation,
						attempt,
						bundled.bundle,
						publicBootstrap,
					)
				: undefined;
			initialAdmission.assertFresh();
			const previous = attempt.journal.slots["controller-install"];
			if (
				previous?.state === "committed" &&
				attempt.journal.controllerReadyEvidence
			) {
				initialAdmission.assertFresh();
				if (bundledHash !== undefined && previous.requestHash !== bundledHash) {
					return unknown();
				}
				return {
					evidence: attempt.journal.controllerReadyEvidence,
					assertFresh: initialAdmission.assertTime,
				};
			}
			if (previous || attempt.status !== "allocating") {
				return unknown();
			}
			const requestHash =
				bundledHash ??
				executionControllerInstallRequestHash(allocation, attempt);
			const intent = {
				requestHash,
				idempotencyKey: `controller-install:${randomUUID()}`,
				state: "intent" as const,
			};
			const intended = executionAttemptRecordSchema.parse({
				...attempt,
				casRevision: attempt.casRevision + 1,
				journal: {
					...attempt.journal,
					slots: { ...attempt.journal.slots, "controller-install": intent },
				},
			});
			initialAdmission.assertFresh();
			await store.updateAttempt(
				scope,
				attempt.casRevision,
				intended,
				initialAdmission.assertFresh,
			);
			initialAdmission.assertFresh();
			attempt = intended;
			const ioWindow = bundled
				? { wall: now(), mono: performance.now() }
				: undefined;
			let ioClosed = false;
			const assertIoFresh = () => {
				if (!ioWindow) {
					return Infinity;
				}
				const wall = now(),
					elapsed = performance.now() - ioWindow.mono;
				if (
					ioClosed ||
					!Number.isSafeInteger(wall) ||
					!Number.isSafeInteger(ioWindow.wall) ||
					!Number.isFinite(elapsed) ||
					elapsed < 0 ||
					wall < ioWindow.wall ||
					wall >= allocation.originalExecutionExpiresAt ||
					wall - ioWindow.wall >= 30000 ||
					elapsed >=
						Math.min(
							30000,
							allocation.originalExecutionExpiresAt - ioWindow.wall,
						)
				) {
					ioClosed = true;
					return unknown();
				}
				return Math.min(
					30000 - (wall - ioWindow.wall),
					allocation.originalExecutionExpiresAt - wall,
					Math.min(
						30000,
						allocation.originalExecutionExpiresAt - ioWindow.wall,
					) - elapsed,
				);
			};
			try {
				// Every port boundary rechecks the ACTUAL lock/store and a fresh signed Source proof.
				// PG loss during staging cannot dispatch the later privileged installer command.
				const runtime = this.options.runtime;
				const guardedRuntime: PrivateExecutionControllerServiceOptions["runtime"] =
					{
						name: runtime.name,
						inspectState: async (handle) => {
							assertIoFresh();
							const admission = await guard();
							const inspect = runtime.inspectState;
							admission.assertFresh();
							assertIoFresh();
							const state = await Reflect.apply(inspect, runtime, [handle]);
							admission.assertFresh();
							assertIoFresh();
							return state;
						},
						writeFile: async (handle, path, content) => {
							assertIoFresh();
							const admission = await guard();
							const write = runtime.writeFile;
							admission.assertFresh();
							assertIoFresh();
							await Reflect.apply(write, runtime, [handle, path, content]);
							admission.assertFresh();
							assertIoFresh();
						},
						exec: async (handle, command, options) => {
							assertIoFresh();
							const admission = await guard();
							const execute = runtime.exec;
							admission.assertFresh();
							assertIoFresh();
							let execOptions = options;
							if (bundled) {
								const requestedTimeout = options?.timeoutMs ?? 20000;
								admission.assertFresh();
								const remaining = assertIoFresh();
								const timeoutMs = Math.floor(
									Math.min(20000, requestedTimeout, remaining),
								);
								if (
									!Number.isFinite(requestedTimeout) ||
									requestedTimeout <= 0 ||
									timeoutMs < 1
								) {
									return unknown();
								}
								execOptions = { timeoutMs };
							}
							const result = await Reflect.apply(execute, runtime, [
								handle,
								command,
								execOptions,
							]);
							admission.assertFresh();
							assertIoFresh();
							return result;
						},
					};
				const observation = bundled
					? await new PrivateBoatBundledControllerRuntime(
							guardedRuntime,
							bundled.bundle,
							publicBootstrap,
						).install(allocation, attempt, ioWindow)
					: await new PrivateBoatExecutionControllerRuntime(
							guardedRuntime,
						).install(allocation, attempt);
				ioClosed = true;
				const finalAdmission = await guard();
				const currentIssuer = await readIssuer();
				finalAdmission.assertFresh();
				const key = evidenceKey(currentIssuer, signers.evidence);
				const registrationId = randomUUID();
				finalAdmission.assertFresh();
				const evidence = signControllerReadyEvidence(
					{
						version: 2,
						authorityClass: "platform-controller-evidence",
						platformIssuerId: key.issuerId,
						keyId: key.keyId,
						keyRevision: key.keyRevision,
						registryRevision: key.registryRevision,
						backendDeploymentId: currentIssuer.backendDeploymentId,
						purpose: "execution-recovery",
						audience: `phantom:controller-evidence:${currentIssuer.backendDeploymentId}:v2`,
						observedAt: now(),
						kind: "controller-ready",
						registrationRevision: 1,
						subject: {
							...executionActorSubjectSchema
								.strip()
								.parse(attempt.binding.source),
							assignedScopeHash: attempt.assignedScopeHash,
							physicalSandboxId: attempt.physicalSandboxId,
							reservationIntentHash:
								attempt.binding.source.reservationIntentHash,
							parentContentHash: allocation.parentContentHash,
							parentContentRevision: allocation.parentContentRevision,
							executionExpiresAt: allocation.originalExecutionExpiresAt,
							applicationRuntimeSha256:
								attempt.binding.source.applicationRuntimeSha256,
							controllerInstanceId: observation.controllerInstanceId,
							rootBootId: observation.rootBootId,
							controllerRegistrationId: registrationId,
						},
						platformControllerSha256: attempt.binding.platformControllerSha256,
						allocationReceiptId: attempt.journal.slots.create!.receiptId,
						providerObservationReceiptId: executionCanonicalHash(
							"provider-controller-observation",
							{
								provider: attempt.provider,
								handle: attempt.providerHandle,
								observation,
							},
						),
						challengeHash: executionCanonicalHash(
							"platform-controller-challenge",
							{
								challenge: observation.challenge,
								scopeHash: attempt.assignedScopeHash,
							},
						),
					},
					signers.evidence.privateKey,
				);
				const { signature, ...signed } = evidence;
				if (!verifyExecutionSignature(signed, signature, key.publicKey)) {
					return unknown();
				}
				await checkState();
				finalAdmission.assertFresh();
				const complete = executionAttemptRecordSchema.parse({
					...attempt,
					status: "controller-ready",
					casRevision: attempt.casRevision + 1,
					journal: {
						...attempt.journal,
						controllerReadyEvidence: evidence,
						slots: {
							...attempt.journal.slots,
							"controller-install": {
								...intent,
								state: "committed",
								receiptId: registrationId,
								evidenceHash: executionCanonicalHash(
									"controller-ready-evidence",
									evidence,
								),
								completedAt: now(),
							},
						},
					},
				});
				finalAdmission.assertFresh();
				await store.updateAttempt(
					scope,
					attempt.casRevision,
					complete,
					finalAdmission.assertFresh,
				);
				finalAdmission.assertFresh();
				return { evidence, assertFresh: finalAdmission.assertTime };
			} catch {
				ioClosed = true;
				try {
					const row = await store.attempt(scope, attemptId);
					if (row) {
						const current = executionAttemptRecordSchema.parse(row);
						if (
							current.casRevision === attempt.casRevision &&
							current.journal.slots["controller-install"]?.state === "intent"
						) {
							const held: ExecutionAttemptRecord = {
								...current,
								status: "unknown",
								casRevision: current.casRevision + 1,
								journal: {
									...current.journal,
									slots: {
										...current.journal.slots,
										"controller-install": { ...intent, state: "unknown" },
									},
								},
							};
							await store.updateAttempt(scope, current.casRevision, held);
						}
					}
				} catch {
					/* Lost DB authority retains the already durable intent/hold. Never replay. */
				}
				return unknown();
			}
		});
		result.assertFresh();
		return result.evidence;
	}
}

export async function loadControllerSigners(
	issuer: TrustedExecutionIssuer,
): Promise<Signers | null> {
	const request = await platformSigner(issuer);
	const raw = process.env.PLOY_EXECUTION_CONTROLLER_SIGNERS_JSON;
	if (!request || !raw) {
		return null;
	}
	try {
		const values = parseExecutionJson(raw);
		if (!values || typeof values !== "object" || Array.isArray(values)) {
			return null;
		}
		const candidates = issuer.publicMetadata.keys.filter(
			(key) => key.status === "active" && key.role === "controller-evidence",
		);
		if (candidates.length !== 1) {
			return null;
		}
		const key = candidates[0];
		const privateKey = (values as Record<string, unknown>)[
			`${key.issuerId}:${key.keyId}:${key.keyRevision}`
		];
		if (typeof privateKey !== "string") {
			return null;
		}
		const evidence = {
			issuerId: key.issuerId,
			keyId: key.keyId,
			keyRevision: key.keyRevision,
			registryRevision: key.registryRevision,
			privateKey,
		};
		evidenceKey(issuer, evidence);
		return { request, evidence };
	} catch {
		return null;
	}
}

/** Real persisted store/server-only signer composition; deliberately NOT mounted or invoked at startup. */
export function createPrivatePlatformExecutionControllerService(
	runtime: BoatRuntime,
): PrivateExecutionControllerService {
	return new NativeOwnerCheckedControllerService({
		store: executionGrowthLedgerStore,
		runtime,
		loadSigners: loadControllerSigners,
	});
}
function bundledConfiguration(raw: unknown): Readonly<{
	bundle: ExecutionControllerBundle;
	operator: ExecutionOperatorConfiguration;
}> {
	if (
		!raw ||
		typeof raw !== "object" ||
		Object.getPrototypeOf(raw) !== Object.prototype ||
		Reflect.ownKeys(raw).length !== 2
	) {
		return unknown();
	}
	const fields = Object.getOwnPropertyDescriptors(raw);
	if (
		Object.keys(fields).sort().join(",") !== "bundle,operatorConfiguration" ||
		!Object.hasOwn(fields.bundle, "value") ||
		!Object.hasOwn(fields.operatorConfiguration, "value")
	) {
		return unknown();
	}
	const operator = executionOperatorConfiguration(
		fields.operatorConfiguration.value,
	);
	const bundle = fields.bundle.value as ExecutionControllerBundle;
	executionControllerBundleMaterial(bundle);
	return Object.freeze({ bundle, operator });
}
class NativeOwnerCheckedControllerService extends PrivateExecutionControllerService {
	public override async install(
		scope: ExecutionLedgerScope,
		attemptId: string,
	): ReturnType<PrivateExecutionControllerService["install"]> {
		await assertNativeResourceOwnerGrowth(scope, attemptId);
		return await super.install(scope, attemptId);
	}
}
