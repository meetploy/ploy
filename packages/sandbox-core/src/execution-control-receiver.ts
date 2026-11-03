import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import {
	executionControlClaimSchema,
	executionControlStage,
} from "./execution-control-claim-contract.js";
import { ExecutionControlPlanClient } from "./execution-control-plan-client.js";
import {
	executionControlRequestSchema,
	verifyExecutionControlRequest,
	executionControlRequestHash,
} from "./execution-control.js";
import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionAttemptMatchesAllocation,
	trustedExecutionIssuerSchema,
} from "./execution-ledger.js";
import { ExecutionProofClient } from "./execution-proof-client.js";
import { executionRegistrationPublicTrust } from "./execution-registration.js";
import { executionRootAuthorizationPinSchema } from "./execution-root-authorization.js";
import { rootTransportHoldsAllocation } from "./execution-root-custody.js";

import type { ExecutionControlClaim } from "./execution-control-claim-contract.js";
import type { ExecutionControlPlanReply } from "./execution-control-plan.js";
import type { ExecutionControlRequest } from "./execution-control.js";
import type {
	ExecutionLedgerScope,
	ExecutionStageName,
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
	TrustedExecutionIssuer,
} from "./execution-ledger.js";
import type { ExecutionProofClientOptions } from "./execution-proof-client.js";
import type { ExecutionProofResponse } from "./execution-proof-contract.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";
import type { ExecutionRootSnapshotServiceOptions } from "./execution-root-snapshot-service.js";

export interface ExecutionControlReceiverOptions
	extends Omit<ExecutionRootSnapshotServiceOptions, "loadSigners"> {
	monotonic?: () => number;
	/** Existing platform-request key only; receiver never needs the controller-evidence private key. */
	loadRequestSigner: (
		issuer: Parameters<ExecutionRootSnapshotServiceOptions["loadSigners"]>[0],
	) => Promise<ExecutionProofClientOptions["requestSigner"] | null>;
}
export interface ExecutionControlClaimReceipt {
	claimId: string;
	allocationId: string;
	attemptId: string;
	claimCasRevision: number;
	requestHash: string;
	runtimeAvailable: false;
}
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROL_CLAIM_UNAVAILABLE");
}
/** Private authenticated intent receiver ONLY. It cannot invoke Root, transfer bytes, start an agent or return an effect permit. */
async function claimControlInternal(
	raw: unknown,
	options: ExecutionControlReceiverOptions,
	capture: boolean,
): Promise<{
	receipt: ExecutionControlClaimReceipt;
	birth?: CapturedExecutionControlBirth;
}> {
	let pendingBirth: CapturedExecutionControlBirth | undefined;
	const clock = options.clock ?? Date.now,
		monotonic = options.monotonic ?? (() => performance.now());
	const wallStart = clock(),
		started = monotonic();
	const abort = new AbortController();
	let closed = false,
		timer: ReturnType<typeof setTimeout> | undefined,
		sourceTimer: ReturnType<typeof setTimeout> | undefined;
	let rejectDeadline: ((reason: Error) => void) | undefined;
	try {
		const value = typeof raw === "string" ? parseExecutionJson(raw) : raw;
		executionSignedBytes(value);
		const request = executionControlRequestSchema.parse(value),
			a = request.assertion,
			subject = a.pin.subject;
		const scope: ExecutionLedgerScope = {
			organizationId: subject.organizationId,
			projectId: subject.projectId,
			allocationId: subject.allocationId,
		};
		const deadline = Math.min(
				wallStart + 30000,
				a.expiresAt,
				subject.executionExpiresAt,
			),
			budget = deadline - wallStart;
		let sourceWindow:
			| { wallStart: number; monotonicStart: number; expiresAt: number }
			| undefined;
		let authorizationExpiresAt = deadline;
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
				wallStart < a.issuedAt ||
				wall < wallStart ||
				wall >= Math.min(deadline, authorizationExpiresAt) ||
				elapsed < 0 ||
				elapsed >= budget ||
				(sourceWindow &&
					(wall < sourceWindow.wallStart ||
						wall - sourceWindow.wallStart >= 250 ||
						mono < sourceWindow.monotonicStart ||
						mono - sourceWindow.monotonicStart >= 250 ||
						(capture &&
							mono - sourceWindow.monotonicStart >=
								Math.min(
									250,
									authorizationExpiresAt - sourceWindow.wallStart,
								))))
			) {
				closed = true;
				abort.abort();
				return unavailable();
			}
		};
		let ownedSourceBudget = 250;
		const shortenOwnedSourceWindow = () => {
			if (!capture || !sourceWindow) {
				return;
			}
			const next = Math.min(
				ownedSourceBudget,
				authorizationExpiresAt - sourceWindow.wallStart,
			);
			sourceWindow.expiresAt = Math.min(
				sourceWindow.expiresAt,
				authorizationExpiresAt,
			);
			if (next >= ownedSourceBudget) {
				return;
			}
			ownedSourceBudget = next;
			if (sourceTimer !== undefined) {
				clearTimeout(sourceTimer);
			}
			const remaining = () =>
				Math.min(
					ownedSourceBudget - (clock() - sourceWindow!.wallStart),
					ownedSourceBudget - (monotonic() - sourceWindow!.monotonicStart),
				);
			const wake = () => {
				if (!closed && remaining() > 0) {
					sourceTimer = setTimeout(wake, Math.max(0, remaining()));
					return;
				}
				closed = true;
				abort.abort();
				rejectDeadline?.(
					new ExecutionAuthorityError("EXECUTION_CONTROL_CLAIM_UNAVAILABLE"),
				);
			};
			sourceTimer = setTimeout(wake, Math.max(0, remaining()));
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
				const rawIssuer = await options.store.issuer(
					scope.organizationId,
					scope.projectId,
					a.issuerId,
				);
				assertLock();
				if (!rawIssuer) {
					return unavailable();
				}
				const issuer = trustedExecutionIssuerSchema.parse(rawIssuer);
				if (issuer.status !== "active") {
					return unavailable();
				}
				return issuer;
			};
			const readState = async () => {
				assertLock();
				const rawParent = await options.store.allocation(scope);
				assertLock();
				const rawAttempt = await options.store.attempt(
					scope,
					subject.attemptId,
				);
				assertLock();
				if (!rawParent || !rawAttempt) {
					return unavailable();
				}
				const parent = executionAllocationRecordSchema.parse(rawParent),
					attempt = executionAttemptRecordSchema.parse(rawAttempt);
				const stages: Record<
					typeof a.action,
					{ prior: ExecutionStageName; status: string }
				> = {
					"bootstrap-pinned": {
						prior: "controller-install",
						status: "controller-ready",
					},
					"transfer-chunk": { prior: "manifest", status: "restoring" },
					restore: { prior: "manifest", status: "restoring" },
					"install-current-auth": { prior: "restore", status: "restoring" },
					"start-restored": { prior: "auth", status: "auth-installed" },
				};
				const prior = attempt.journal.slots[stages[a.action].prior],
					ready = attempt.journal.controllerReadyEvidence;
				const {
					executionAction: _action,
					expectedStageReceiptId: _prior,
					credentialBindingHash: _credential,
					credentialAuthorizationRevision: _revision,
					controllerReadyEvidence: suppliedReady,
					...assigned
				} = subject;
				const stage = executionControlStage[a.action];
				if (
					!executionAttemptMatchesAllocation(parent, attempt) ||
					parent.currentAttemptId !== attempt.id ||
					parent.status !== "open" ||
					parent.originalExecutionExpiresAt <= clock() ||
					!attempt.active ||
					!attempt.providerHandle ||
					rootTransportHoldsAllocation(attempt.journal.rootTransport) ||
					attempt.status !== stages[a.action].status ||
					!("backupBindingHash" in attempt.binding.source) ||
					request.backupBindingHash !==
						attempt.binding.source.backupBindingHash ||
					request.attemptReceiptId !==
						attempt.journal.slots.create?.receiptId ||
					attempt.journal.slots.create?.state !== "committed" ||
					!ready ||
					attempt.journal.slots["controller-install"]?.state !== "committed" ||
					prior?.state !== "committed" ||
					prior.receiptId !== subject.expectedStageReceiptId ||
					prior.completedAt === undefined ||
					prior.completedAt > clock() ||
					!executionSignedBytes(ready).equals(
						executionSignedBytes(suppliedReady),
					) ||
					!executionSignedBytes(ready.subject).equals(
						executionSignedBytes(assigned),
					) ||
					request.assertion.contentHash !==
						attempt.binding.source.contentHash ||
					(stage !== null && attempt.journal.slots[stage] !== undefined) ||
					Object.values(attempt.journal.slots).some(
						(slot) => slot?.state === "unknown" || slot?.state === "intent",
					) ||
					(attempt.journal.controlClaims ?? []).some(
						(claim) =>
							claim.state !== "committed" ||
							claim.nonceHash ===
								executionCanonicalHash("execution-control-nonce", a.nonce) ||
							claim.idempotencyKey === a.idempotencyKey ||
							(claim.action === a.action &&
								(a.action !== "transfer-chunk" ||
									("index" in request.body &&
										claim.chunk?.index === request.body.index))),
					)
				) {
					return unavailable();
				}
				return { parent, attempt };
			};
			const issuer = await readIssuer(),
				initial = await readState();
			const trust = executionRegistrationPublicTrust(issuer);
			// Authenticate the outer signature before loading any platform signer or querying Source.
			authenticateEnvelope(
				request,
				trust,
				initial.attempt.binding.source.contentHash,
			);
			if (
				a.pin.allocationCasRevision !== initial.parent.casRevision ||
				a.pin.attemptCasRevision !== initial.attempt.casRevision ||
				a.pin.issuerRevision !== issuer.issuerRevision ||
				a.pin.keyRevision !== issuer.keyRevision ||
				a.pin.revocationRevision !== issuer.issuerRevision ||
				a.pin.controllerRegistrationRevision !==
					subject.controllerReadyEvidence.registrationRevision
			) {
				return unavailable();
			}
			const requestSigner = await options.loadRequestSigner(issuer);
			assertLock();
			if (!requestSigner) {
				return unavailable();
			}
			sourceWindow = {
				wallStart: clock(),
				monotonicStart: monotonic(),
				expiresAt: deadline,
			};
			sourceTimer = setTimeout(
				() => {
					closed = true;
					abort.abort();
					rejectDeadline?.(
						new ExecutionAuthorityError("EXECUTION_CONTROL_CLAIM_UNAVAILABLE"),
					);
				},
				Math.max(0, Math.min(250, deadline - clock())),
			);
			const transport: typeof fetch = async (url, init) => {
				assertLock();
				const response = await (options.transport ?? fetch)(url, {
					...init,
					signal: init?.signal
						? AbortSignal.any([abort.signal, init.signal])
						: abort.signal,
				});
				assertLock();
				return response;
			};
			const proofClient = new ExecutionProofClient({
				origin: issuer.publicMetadata.backendOrigin,
				requestSigner,
				readCurrentTrust: async () =>
					executionRegistrationPublicTrust(await readIssuer()),
				clock,
				transport,
			});
			const proof = await proofClient.request(
				"current-authorization",
				subject,
				a.nonce,
			);
			assertLock();
			if (proof.action !== "current-authorization") {
				return unavailable();
			}
			authorizationExpiresAt = Math.min(
				authorizationExpiresAt,
				proof.expiresAt,
			);
			assertLock();
			shortenOwnedSourceWindow();
			const planClient = new ExecutionControlPlanClient({
				origin: issuer.publicMetadata.backendOrigin,
				signer: requestSigner,
				readCurrentTrust: async () =>
					executionRegistrationPublicTrust(await readIssuer()),
				clock,
				monotonic,
				transport,
			});
			const plan = await planClient.read(
				{
					subject,
					contentHash: a.contentHash,
					idempotencyKey: a.idempotencyKey,
					controlRequestHash: a.requestHash,
					expectedPlan: null,
					nonce: a.nonce,
				},
				sourceWindow,
			);
			assertLock();
			authorizationExpiresAt = Math.min(authorizationExpiresAt, plan.expiresAt);
			assertLock();
			shortenOwnedSourceWindow();
			const currentIssuer = await readIssuer(),
				current = await readState();
			if (
				executionCanonicalHash("control-receiver-issuer", currentIssuer) !==
					executionCanonicalHash("control-receiver-issuer", issuer) ||
				current.parent.casRevision !== initial.parent.casRevision ||
				current.attempt.casRevision !== initial.attempt.casRevision
			) {
				return unavailable();
			}
			const pin = executionRootAuthorizationPinSchema.parse({
				subject,
				issuerId: currentIssuer.id,
				issuerRevision: currentIssuer.issuerRevision,
				keyRevision: currentIssuer.keyRevision,
				revocationRevision: currentIssuer.issuerRevision,
				allocationCasRevision: current.parent.casRevision,
				attemptCasRevision: current.attempt.casRevision,
				ownerRevision: proof.proof.ownerRevision,
				repositoryAuthorizationRevision:
					proof.proof.repositoryAuthorizationRevision,
				configurationPolicyRevision: proof.proof.configurationPolicyRevision,
				policyPublicationHash: proof.proof.policyPublicationHash,
				controllerRegistrationRevision:
					subject.controllerReadyEvidence.registrationRevision,
			});
			verifyExecutionControlRequest(
				request,
				{
					trust: executionRegistrationPublicTrust(currentIssuer),
					pin,
					contentHash: current.attempt.binding.source.contentHash,
					action: a.action,
					businessBody: plan.businessBody,
				},
				clock(),
			);
			const claimedAt = clock();
			const claim = executionControlClaimSchema.parse({
				id: executionCanonicalHash("execution-control-claim-id", {
					allocationId: scope.allocationId,
					attemptId: current.attempt.id,
					nonce: a.nonce,
					requestHash: a.requestHash,
				}),
				action: a.action,
				scopeHash: a.scopeHash,
				controllerInstanceId: a.controllerInstanceId,
				rootBootId: a.rootBootId,
				requestHash: a.requestHash,
				executionAssertionHash: executionCanonicalHash(
					"execution-control-assertion",
					a,
				),
				idempotencyKey: a.idempotencyKey,
				nonceHash: executionCanonicalHash("execution-control-nonce", a.nonce),
				planOperationId: plan.operationId,
				planRevision: plan.planRevision,
				planHash: plan.planHash,
				claimedAt,
				authorityExpiresAt: deadline,
				preClaimCasRevision: current.attempt.casRevision,
				claimCasRevision: current.attempt.casRevision + 1,
				state: "intent",
				...(a.action === "transfer-chunk" && "chunkBase64" in request.body
					? {
							chunk: {
								index: request.body.index,
								sha256: request.body.chunkSha256,
								encodedBytes: Buffer.byteLength(request.body.chunkBase64),
								manifestHash: request.body.transferManifestHash,
							},
						}
					: {}),
			});
			const next = structuredClone(current.attempt),
				stage = executionControlStage[a.action];
			next.casRevision++;
			next.journal.controlClaims = [
				...(next.journal.controlClaims ?? []),
				claim,
			];
			if (stage !== null) {
				next.journal.slots[stage] = {
					requestHash: a.requestHash,
					idempotencyKey: a.idempotencyKey,
					state: "intent",
					acceptedAt: claimedAt,
				};
			}
			assertLock();
			await options.store.updateAttempt(
				scope,
				current.attempt.casRevision,
				executionAttemptRecordSchema.parse(next),
				assertLock,
			);
			assertLock();
			const receipt: ExecutionControlClaimReceipt = {
				claimId: claim.id,
				allocationId: scope.allocationId,
				attemptId: next.id,
				claimCasRevision: next.casRevision,
				requestHash: a.requestHash,
				runtimeAvailable: false,
			};
			if (capture) {
				pendingBirth = structuredClone({
					receipt,
					request,
					issuer: currentIssuer,
					allocation: current.parent,
					before: current.attempt,
					after: next,
					claim,
					sourceAuthorization: proof,
					sourcePlan: plan,
					window: {
						wallStart,
						monotonicStart: started,
						deadline,
						sourceWallStart: sourceWindow.wallStart,
						sourceMonotonicStart: sourceWindow.monotonicStart,
						expiresAt: Math.min(
							deadline,
							authorizationExpiresAt,
							sourceWindow.wallStart + 250,
						),
					},
				});
				// The in-process wire result must be the exact result of this fresh callback, not a reconstructed receipt.
				pendingBirth.receipt = receipt;
				assertLock();
			}
			return receipt;
		});
		const timeout = new Promise<never>((_resolve, reject) => {
			rejectDeadline = reject;
			timer = setTimeout(
				() => {
					closed = true;
					abort.abort();
					reject(
						new ExecutionAuthorityError("EXECUTION_CONTROL_CLAIM_UNAVAILABLE"),
					);
				},
				Math.max(
					0,
					Math.min(deadline - clock(), budget - (monotonic() - started)),
				),
			);
		});
		const receipt = await Promise.race([operation, timeout]);
		check();
		// COMMIT and release the claim lock before any future Root/snapshot lock can be acquired.
		if (!capture) {
			return { receipt };
		}
		if (!pendingBirth || pendingBirth.receipt !== receipt) {
			return unavailable();
		}
		assertBirthWindow(pendingBirth, options);
		const birth = freezeBirth(pendingBirth);
		check();
		assertBirthWindow(birth, options);
		return { receipt, birth };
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
		if (sourceTimer !== undefined) {
			clearTimeout(sourceTimer);
		}
	}
}
function authenticateEnvelope(
	request: ExecutionControlRequest,
	trust: ExecutionRegistrationPublicTrust,
	contentHash: string,
): void {
	const a = request.assertion,
		s = a.pin.subject;
	const identities = new Set<string>(),
		active = new Set<string>();
	for (const key of trust.keys) {
		const identity = JSON.stringify([
				key.issuerId,
				key.keyId,
				key.keyRevision,
				key.registryRevision,
			]),
			name = JSON.stringify([key.issuerId, key.keyId]);
		if (
			identities.has(identity) ||
			(key.status === "active" && active.has(name)) ||
			trust.keys.some(
				(other) => other.publicKey === key.publicKey && other.role !== key.role,
			)
		) {
			return unavailable();
		}
		identities.add(identity);
		if (key.status === "active") {
			active.add(name);
		}
	}
	const keys = trust.keys.filter(
		(key) =>
			key.role === "backend-response" &&
			key.status === "active" &&
			key.issuerId === a.issuerId &&
			key.issuerRevision === a.issuerRevision &&
			key.keyId === a.keyId &&
			key.keyRevision === a.keyRevision &&
			key.registryRevision === a.registryRevision,
	);
	const { signature, ...unsigned } = a;
	if (
		keys.length !== 1 ||
		a.issuerId !== trust.allocationIssuerId ||
		s.allocationIssuerId !== trust.allocationIssuerId ||
		s.organizationId !== trust.organizationId ||
		s.projectId !== trust.projectId ||
		s.trustedBackendOwnerId !== trust.trustedBackendOwnerId ||
		s.backendPrincipalId !== trust.backendPrincipalId ||
		s.controllerReadyEvidence.backendDeploymentId !==
			trust.backendDeploymentId ||
		a.contentHash !== contentHash ||
		a.requestHash !== executionControlRequestHash(request) ||
		!verifyExecutionSignature(unsigned, signature, keys[0].publicKey)
	) {
		return unavailable();
	}
}
export interface CapturedExecutionControlBirth {
	receipt: ExecutionControlClaimReceipt;
	request: ExecutionControlRequest;
	issuer: TrustedExecutionIssuer;
	allocation: ExecutionAllocationRecord;
	before: ExecutionAttemptRecord;
	after: ExecutionAttemptRecord;
	claim: ExecutionControlClaim;
	sourceAuthorization: ExecutionProofResponse;
	sourcePlan: ExecutionControlPlanReply;
	window: {
		wallStart: number;
		monotonicStart: number;
		deadline: number;
		sourceWallStart: number;
		sourceMonotonicStart: number;
		expiresAt: number;
	};
}
function assertBirthWindow(
	birth: CapturedExecutionControlBirth,
	options: Pick<ExecutionControlReceiverOptions, "clock" | "monotonic">,
): void {
	const wall = (options.clock ?? Date.now)(),
		mono = (options.monotonic ?? (() => performance.now()))(),
		w = birth.window;
	const total = w.deadline - w.wallStart,
		source = Math.min(250, w.expiresAt - w.sourceWallStart);
	if (
		!Number.isSafeInteger(wall) ||
		!Number.isFinite(mono) ||
		wall < w.wallStart ||
		wall < w.sourceWallStart ||
		wall >= w.expiresAt ||
		mono < w.monotonicStart ||
		mono < w.sourceMonotonicStart ||
		mono - w.monotonicStart >= total ||
		mono - w.sourceMonotonicStart >= source ||
		total <= 0 ||
		source <= 0
	) {
		unavailable();
	}
}
function freezeBirth<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const item of Object.values(value)) {
			freezeBirth(item);
		}
		Object.freeze(value);
	}
	return value;
}
export async function claimExecutionControl(
	raw: unknown,
	options: ExecutionControlReceiverOptions,
): Promise<ExecutionControlClaimReceipt> {
	return (await claimControlInternal(raw, options, false)).receipt;
}
/** Private provenance capture only. Generic stores/callbacks can simulate this class; its brand alone is NOT Host authority or a Root permit. */
export class OwnedExecutionControlClaimReceiver {
	readonly #options: ExecutionControlReceiverOptions;
	readonly #births = new WeakMap<object, CapturedExecutionControlBirth>();
	public constructor(options: ExecutionControlReceiverOptions) {
		this.#options = Object.freeze({ ...options });
	}
	public async claim(raw: unknown): Promise<object> {
		const result = await claimControlInternal(raw, this.#options, true);
		if (!result.birth) {
			unavailable();
		}
		assertBirthWindow(result.birth, this.#options);
		const token = Object.freeze({});
		this.#births.set(token, result.birth);
		return token;
	}
	public take(token: object): CapturedExecutionControlBirth {
		const birth = this.#births.get(token);
		this.#births.delete(token);
		if (!birth) {
			unavailable();
		}
		assertBirthWindow(birth, this.#options);
		return birth;
	}
	public close(token: object): void {
		this.#births.delete(token);
	}
}
