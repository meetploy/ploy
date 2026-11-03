import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import {
	executionControlMetadataRequestSchema,
	signExecutionControlMetadataReply,
	verifyExecutionControlMetadataRequest,
	verifyExecutionControlMetadataReply,
} from "./execution-control-metadata.js";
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

import type { ExecutionControlMetadataReply } from "./execution-control-metadata.js";
import type {
	ExecutionLedgerScope,
	ExecutionStageName,
	TrustedExecutionIssuer,
} from "./execution-ledger.js";
import type { ExecutionRootSnapshotServiceOptions } from "./execution-root-snapshot-service.js";

export interface ExecutionControlMetadataServiceOptions
	extends ExecutionRootSnapshotServiceOptions {
	monotonic?: () => number;
	/** Internal HTTP entry clocks, never request JSON or an authorization grant. */
	requestWindow?: { wallStart: number; monotonicStart: number };
}
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROL_METADATA_UNAVAILABLE");
}

/** Backend-only, read-only authoritative pin projection. No HTTP mount, nonce mutation or effect permission. */
export async function readExecutionControlPin(
	raw: unknown,
	options: ExecutionControlMetadataServiceOptions,
): Promise<ExecutionControlMetadataReply> {
	const now = options.clock ?? Date.now,
		monotonic = options.monotonic ?? (() => performance.now());
	const wallStart = options.requestWindow?.wallStart ?? now(),
		started = options.requestWindow?.monotonicStart ?? monotonic();
	let closed = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const controller = new AbortController();
	try {
		const input = typeof raw === "string" ? parseExecutionJson(raw) : raw;
		executionSignedBytes(input);
		const request = executionControlMetadataRequestSchema.parse(input),
			subject = request.subject;
		const scope: ExecutionLedgerScope = {
			organizationId: subject.organizationId,
			projectId: subject.projectId,
			allocationId: subject.allocationId,
		};
		const budget = Math.min(30000, request.assertion.expiresAt - wallStart);
		const fail = (): never => {
			closed = true;
			controller.abort();
			return unavailable();
		};
		const checkTime = () => {
			const wall = now(),
				elapsed = monotonic() - started;
			if (
				closed ||
				!Number.isSafeInteger(wallStart) ||
				!Number.isSafeInteger(wall) ||
				wall < wallStart ||
				wallStart < request.assertion.issuedAt ||
				wall < request.assertion.issuedAt ||
				wall >= request.assertion.expiresAt ||
				wall - wallStart >= budget ||
				!Number.isFinite(elapsed) ||
				elapsed < 0 ||
				elapsed >= budget
			) {
				return fail();
			}
		};
		checkTime();
		const lock = options.store.assertAllocationLock;
		if (!lock) {
			return fail();
		}
		const assertLock = () => {
			checkTime();
			Reflect.apply(lock, options.store, [scope]);
			checkTime();
		};
		const operation = options.store.withAllocationLock(scope, async () => {
			assertLock();
			const readIssuer = async () => {
				assertLock();
				const row = await options.store.issuer(
					scope.organizationId,
					scope.projectId,
					request.assertion.issuerId,
				);
				assertLock();
				if (!row) {
					return fail();
				}
				const issuer = trustedExecutionIssuerSchema.parse(row);
				if (issuer.status !== "active") {
					return fail();
				}
				verifyExecutionControlMetadataRequest(
					request,
					executionRegistrationPublicTrust(issuer),
					now(),
				);
				return issuer;
			};
			const readState = async () => {
				assertLock();
				const parentRaw = await options.store.allocation(scope);
				assertLock();
				const attemptRaw = await options.store.attempt(
					scope,
					subject.attemptId,
				);
				assertLock();
				if (!parentRaw || !attemptRaw) {
					return fail();
				}
				const parent = executionAllocationRecordSchema.parse(parentRaw),
					attempt = executionAttemptRecordSchema.parse(attemptRaw);
				const evidence = attempt.journal.controllerReadyEvidence,
					install = attempt.journal.slots["controller-install"],
					create = attempt.journal.slots.create;
				const priorStages: Record<
					typeof subject.executionAction,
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
				const stage = priorStages[subject.executionAction],
					prior = attempt.journal.slots[stage.prior];
				const {
					executionAction: _action,
					expectedStageReceiptId: _stage,
					credentialBindingHash: _credential,
					credentialAuthorizationRevision: _revision,
					controllerReadyEvidence: suppliedEvidence,
					...assigned
				} = subject;
				if (
					!executionAttemptMatchesAllocation(parent, attempt) ||
					parent.id !== scope.allocationId ||
					parent.currentAttemptId !== attempt.id ||
					parent.status !== "open" ||
					parent.originalExecutionExpiresAt <= now() ||
					!attempt.active ||
					!attempt.providerHandle ||
					rootTransportHoldsAllocation(attempt.journal.rootTransport) ||
					(attempt.journal.controlClaims ?? []).some(
						(claim) =>
							claim.state === "unknown" ||
							(claim.state === "intent" &&
								(claim.claimedAt > now() || claim.authorityExpiresAt <= now())),
					) ||
					attempt.status !== stage.status ||
					!evidence ||
					install?.state !== "committed" ||
					!install.receiptId ||
					!install.completedAt ||
					install.completedAt > now() ||
					create?.state !== "committed" ||
					!create.receiptId ||
					prior?.state !== "committed" ||
					prior.receiptId !== subject.expectedStageReceiptId ||
					Object.values(attempt.journal.slots).some(
						(slot) => slot?.state === "unknown",
					) ||
					request.assertion.contentHash !==
						attempt.binding.source.contentHash ||
					!executionSignedBytes(evidence).equals(
						executionSignedBytes(suppliedEvidence),
					) ||
					!executionSignedBytes(evidence.subject).equals(
						executionSignedBytes(assigned),
					)
				) {
					return fail();
				}
				return { parent, attempt, evidence, createReceiptId: create.receiptId };
			};
			const issuer = await readIssuer();
			const initial = await readState();
			const signers = await options.loadSigners(issuer);
			assertLock();
			if (!signers) {
				return fail();
			}
			const proofContext = (current: TrustedExecutionIssuer) =>
				executionRegistrationPublicTrust(current);
			const client = new ExecutionProofClient({
				origin: issuer.publicMetadata.backendOrigin,
				requestSigner: signers.request,
				clock: now,
				readCurrentTrust: async () => proofContext(await readIssuer()),
				transport: async (url, init) => {
					assertLock();
					const signal = init?.signal
						? AbortSignal.any([init.signal, controller.signal])
						: controller.signal;
					const response = await (options.transport ?? fetch)(url, {
						...init,
						signal,
					});
					assertLock();
					return response;
				},
			});
			const proof = await client.request(
				"current-authorization",
				subject,
				request.assertion.nonce,
			);
			assertLock();
			if (proof.action !== "current-authorization") {
				return fail();
			}
			const current = await readIssuer(),
				state = await readState();
			if (
				state.parent.casRevision !== initial.parent.casRevision ||
				state.attempt.casRevision !== initial.attempt.casRevision
			) {
				return fail();
			}
			const signer = signers.snapshot;
			const keys = current.publicMetadata.keys.filter(
				(key) =>
					key.status === "active" &&
					key.role === "controller-evidence" &&
					key.issuerId === signer.issuerId &&
					key.keyId === signer.keyId &&
					key.keyRevision === signer.keyRevision &&
					key.registryRevision === signer.registryRevision,
			);
			if (keys.length !== 1) {
				return fail();
			}
			const { signature, ...ready } = state.evidence;
			if (
				state.evidence.platformIssuerId !== keys[0].issuerId ||
				state.evidence.keyId !== keys[0].keyId ||
				state.evidence.keyRevision !== keys[0].keyRevision ||
				state.evidence.registryRevision !== keys[0].registryRevision ||
				!verifyExecutionSignature(ready, signature, keys[0].publicKey)
			) {
				return fail();
			}
			const pin = executionRootAuthorizationPinSchema.parse({
				subject,
				issuerId: current.id,
				issuerRevision: current.issuerRevision,
				keyRevision: current.keyRevision,
				revocationRevision: current.issuerRevision,
				allocationCasRevision: state.parent.casRevision,
				attemptCasRevision: state.attempt.casRevision,
				ownerRevision: proof.proof.ownerRevision,
				repositoryAuthorizationRevision:
					proof.proof.repositoryAuthorizationRevision,
				configurationPolicyRevision: proof.proof.configurationPolicyRevision,
				policyPublicationHash: proof.proof.policyPublicationHash,
				controllerRegistrationRevision: state.evidence.registrationRevision,
			});
			assertLock();
			const reply = signExecutionControlMetadataReply(
				{
					version: 2,
					authorityClass: "platform-execution-metadata",
					purpose: "execution-recovery",
					action: "metadata",
					audience: `backend-execution:${current.backendDeploymentId}:v2`,
					backendDeploymentId: current.backendDeploymentId,
					platformIssuerId: signer.issuerId,
					keyId: signer.keyId,
					keyRevision: signer.keyRevision,
					registryRevision: signer.registryRevision,
					request,
					pin,
					contentHash: state.attempt.binding.source.contentHash,
					attemptReceiptId: state.createReceiptId,
					backupBindingHash:
						"backupBindingHash" in state.attempt.binding.source
							? state.attempt.binding.source.backupBindingHash
							: null,
					upstreamAuthorizationProofHash: executionCanonicalHash(
						"upstream-authorization-proof",
						proof,
					),
					metadataOnly: true,
					runtimeAvailable: false,
					issuedAt: now(),
					expiresAt: request.assertion.expiresAt,
				},
				signer.privateKey,
			);
			assertLock();
			return verifyExecutionControlMetadataReply(
				reply,
				request,
				executionRegistrationPublicTrust(current),
				now(),
			);
		});
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(
				() => {
					closed = true;
					controller.abort();
					reject(
						new ExecutionAuthorityError(
							"EXECUTION_CONTROL_METADATA_UNAVAILABLE",
						),
					);
				},
				Math.max(
					0,
					Math.min(
						budget - (now() - wallStart),
						budget - (monotonic() - started),
					),
				),
			);
		});
		const result = await Promise.race([operation, timeout]);
		checkTime();
		return result;
	} catch {
		closed = true;
		controller.abort();
		return unavailable();
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}
