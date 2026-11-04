import { createHash, randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	ExecutionProofClient,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionAttemptMatchesAllocation,
	executionCanonicalHash,
	executionSignedBytes,
	executionRegistrationPublicTrust,
	trustedExecutionIssuerSchema,
	assertExecutionWorkspaceRecoveryBinding,
} from "@meetploy/sandbox-core";
import { executionRootTransportJournalSchema } from "@meetploy/sandbox-core/private-root-custody";
import {
	rootTransportProvisionEnvelopeHash,
	signPlatformRootTransportProvisionGrant,
} from "@meetploy/sandbox-core/root-provision";
import {
	rootBootTargetSchema,
	rootRecipientEvidenceHash,
	rootRecipientObservationHash,
	sealRootTransportTicket,
	signPlatformRootRecipientEvidence,
} from "@meetploy/sandbox-core/root-transport";

import { BoatRuntime } from "./boat-runtime.js";
import { executionBundledControllerInstallRequestHash } from "./execution-bundled-controller-runtime.js";
import { executionControllerBundleMaterial } from "./execution-controller-bundle.js";
import { loadControllerSigners } from "./execution-controller-service.js";
import { executionLedgerStore as store } from "./execution-ledger-store.js";
import { executionOperatorConfiguration } from "./execution-operator-config.js";
import { PrivateBoatRecipientRuntime } from "./execution-recipient-runtime.js";

import type { ExecutionControllerBundle } from "./execution-controller-bundle.js";
import type {
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
	ExecutionLedgerScope,
	TrustedExecutionIssuer,
} from "@meetploy/sandbox-core";
import type { ExecutionRootTransportJournal } from "@meetploy/sandbox-core/private-root-custody";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const scopeSchema = z
	.object({ organizationId: id, projectId: id, allocationId: id })
	.strict();
const ownerBootId = randomUUID();
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_ROOT_TICKET_UNAVAILABLE");
}
function same(a: unknown, b: unknown): boolean {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
function sha(value: Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}
interface Owner {
	scope: ExecutionLedgerScope;
	allocation: ExecutionAllocationRecord;
	attempt: ExecutionAttemptRecord;
	issuer: TrustedExecutionIssuer;
	journal: ExecutionRootTransportJournal;
	previousAttempt?: ExecutionAttemptRecord;
	busy: boolean;
	startedMono: number;
	readEnd: number;
	lastWall: number;
	lastMono: number;
	invalid: boolean;
	phase: "pending" | "unknown" | "acknowledged";
}
export interface PrivateExecutionRootTicketService {
	provision: (
		scope: ExecutionLedgerScope,
		attemptId: string,
	) => Promise<ExecutionRootTransportJournal>;
	readCompleted: (
		scope: ExecutionLedgerScope,
		attemptId: string,
	) => Promise<ExecutionRootTransportJournal>;
}
/** Actual server composition only; intentionally unmounted. Serialized metadata can never construct a RAM owner. */
export function createPrivateExecutionRootTicketService(
	bundle: ExecutionControllerBundle,
	rawOperator: unknown,
): PrivateExecutionRootTicketService {
	if (arguments.length !== 2) {
		return unavailable();
	}
	const material = executionControllerBundleMaterial(bundle),
		operator = executionOperatorConfiguration(rawOperator);
	const runtime = new BoatRuntime();
	const owners = new Map<string, Owner>();
	const keyFor = (scope: ExecutionLedgerScope, attemptId: string) =>
		executionCanonicalHash("root-ticket-owner", { ...scope, attemptId });
	const assertLock = (scope: ExecutionLedgerScope) => {
		if (!store.assertAllocationLock) {
			return unavailable();
		}
		store.assertAllocationLock(scope);
	};
	const checkOwner = (owner: Owner, delivery: boolean, requireLock = true) => {
		const wall = Date.now(),
			mono = performance.now();
		if (
			owner.invalid ||
			!Number.isSafeInteger(wall) ||
			!Number.isFinite(mono) ||
			wall < owner.lastWall ||
			mono < owner.lastMono ||
			wall >= owner.journal.readExpiresAt ||
			mono >= owner.readEnd
		) {
			owner.invalid = true;
			return unavailable();
		}
		owner.lastWall = wall;
		owner.lastMono = mono;
		if (
			delivery &&
			(wall >= owner.journal.deliveryExpiresAt ||
				mono - owner.startedMono >=
					owner.journal.deliveryExpiresAt - owner.journal.createdAt)
		) {
			return unavailable();
		}
		if (requireLock) {
			assertLock(owner.scope);
		}
	};
	const readCurrent = async (owner: Owner, check: () => void) => {
		check();
		const parentRaw = await store.allocation(owner.scope);
		check();
		const attemptRaw = await store.attempt(owner.scope, owner.attempt.id);
		check();
		const issuerRaw = await store.issuer(
			owner.scope.organizationId,
			owner.scope.projectId,
			owner.allocation.issuerId,
		);
		check();
		if (!parentRaw || !attemptRaw || !issuerRaw) {
			return unavailable();
		}
		const parent = executionAllocationRecordSchema.parse(parentRaw),
			attempt = executionAttemptRecordSchema.parse(attemptRaw),
			issuer = trustedExecutionIssuerSchema.parse(issuerRaw);
		assertExecutionWorkspaceRecoveryBinding(attempt);
		if (
			!executionAttemptMatchesAllocation(parent, attempt) ||
			parent.currentAttemptId !== attempt.id ||
			parent.status === "closed" ||
			parent.casRevision !== owner.allocation.casRevision ||
			!same(parent.binding, owner.allocation.binding) ||
			!same(attempt, owner.attempt) ||
			!same(issuer, owner.issuer) ||
			issuer.status !== "active" ||
			!attempt.active ||
			attempt.status !== "controller-ready" ||
			!same(attempt.journal.rootTransport, owner.journal) ||
			Object.values(attempt.journal.slots).some(
				(slot) => slot?.state === "intent" || slot?.state === "unknown",
			) ||
			(attempt.journal.controlClaims ?? []).some(
				(claim) => claim.state === "intent" || claim.state === "unknown",
			)
		) {
			return unavailable();
		}
		check();
		return { parent, attempt, issuer };
	};
	const admission = async (owner: Owner, check: () => void) => {
		const wallStart = Date.now(),
			monoStart = performance.now();
		await readCurrent(owner, check);
		check();
		const signers = await loadControllerSigners(owner.issuer);
		check();
		if (!signers) {
			return unavailable();
		}
		const client = new ExecutionProofClient({
			origin: owner.issuer.publicMetadata.backendOrigin,
			requestSigner: signers.request,
			readCurrentTrust: async () => {
				const { issuer } = await readCurrent(owner, check);
				check();
				return executionRegistrationPublicTrust(issuer);
			},
		});
		const subject = owner.attempt.binding.source;
		const proof = await client.request(
			"originalAdmissionReceiptId" in subject
				? "initial-admission"
				: "recovery-admission",
			subject,
		);
		check();
		const monotonicEnd = monoStart + proof.expiresAt - wallStart;
		const assertTime = () => {
			const wall = Date.now(),
				mono = performance.now();
			if (
				!Number.isSafeInteger(wall) ||
				!Number.isFinite(mono) ||
				!Number.isSafeInteger(wallStart) ||
				!Number.isFinite(monoStart) ||
				!Number.isFinite(monotonicEnd) ||
				wall < wallStart ||
				wall < proof.issuedAt ||
				wall >= proof.expiresAt ||
				mono < monoStart ||
				mono >= monotonicEnd
			) {
				return unavailable();
			}
		};
		const assertFresh = () => {
			check();
			assertTime();
		};
		assertFresh();
		await readCurrent(owner, assertFresh);
		assertFresh();
		return { proof, signers, assertFresh, assertTime, monotonicEnd };
	};
	const persist = async (
		owner: Owner,
		value: ExecutionRootTransportJournal,
		check?: () => void,
	) => {
		check?.();
		const next = executionAttemptRecordSchema.parse({
			...owner.attempt,
			casRevision: owner.attempt.casRevision + 1,
			journal: { ...owner.attempt.journal, rootTransport: value },
		});
		owner.previousAttempt = owner.attempt;
		const revision = owner.attempt.casRevision;
		owner.attempt = next;
		owner.journal = value;
		await store.updateAttempt(owner.scope, revision, next, check);
		check?.();
	};
	const markUnknown = async (owner: Owner) => {
		const wall = Date.now(),
			mono = performance.now();
		let closed = false,
			timer: ReturnType<typeof setTimeout> | undefined;
		const check = () => {
			if (
				closed ||
				Date.now() < wall ||
				performance.now() < mono ||
				Date.now() - wall >= 3000 ||
				performance.now() - mono >= 3000
			) {
				return unavailable();
			}
			assertLock(owner.scope);
		};
		try {
			const work = store.withAllocationLock(owner.scope, async () => {
				check();
				const row = await store.attempt(owner.scope, owner.attempt.id);
				check();
				const journal = row?.journal.rootTransport;
				if (
					!row ||
					!journal ||
					(!same(row, owner.attempt) &&
						(!owner.previousAttempt || !same(row, owner.previousAttempt)))
				) {
					return;
				}
				owner.attempt = executionAttemptRecordSchema.parse(row);
				owner.journal = executionRootTransportJournalSchema.parse(journal);
				if (journal.state !== "unknown" && journal.state !== "committed") {
					await persist(
						owner,
						executionRootTransportJournalSchema.parse({
							...journal,
							state: "unknown",
						}),
						check,
					);
				}
			});
			await Promise.race([
				work,
				new Promise<void>((resolve) => {
					timer = setTimeout(() => {
						closed = true;
						resolve();
					}, 3000);
				}),
			]);
		} catch {
			// Existing pending metadata holds the allocation even when cleanup cannot acquire or retain its lock.
		} finally {
			closed = true;
			if (timer) {
				clearTimeout(timer);
			}
		}
	};
	const guardedRuntime = (
		owner: Owner,
		check: () => void,
		rpcWall: number,
		rpcMono: number,
	) => {
		const assertRpc = () => {
			check();
			if (
				Date.now() < rpcWall ||
				performance.now() < rpcMono ||
				Date.now() - rpcWall >= 3000 ||
				performance.now() - rpcMono >= 3000
			) {
				return unavailable();
			}
		};
		const before = async () => {
			assertRpc();
			const proof = await admission(owner, assertRpc);
			assertRpc();
			return () => {
				assertRpc();
				proof.assertFresh();
			};
		};
		return {
			name: "boat" as const,
			inspectState: async (handle: string) => {
				assertRpc();
				const method = runtime.inspectState;
				const fresh = await before();
				if (handle !== owner.attempt.providerHandle) {
					return unavailable();
				}
				fresh();
				const value = await Reflect.apply(method, runtime, [handle]);
				fresh();
				await readCurrent(owner, fresh);
				fresh();
				return value;
			},
			writeFile: async (handle: string, path: string, content: string) => {
				assertRpc();
				const method = runtime.writeFile;
				const fresh = await before();
				if (handle !== owner.attempt.providerHandle) {
					return unavailable();
				}
				fresh();
				await Reflect.apply(method, runtime, [handle, path, content]);
				fresh();
				await readCurrent(owner, fresh);
				fresh();
			},
			exec: async (
				handle: string,
				command: string,
				options?: { timeoutMs?: number },
			) => {
				assertRpc();
				const method = runtime.exec;
				const fresh = await before();
				if (handle !== owner.attempt.providerHandle) {
					return unavailable();
				}
				fresh();
				const timeoutMs = Math.floor(
					Math.min(
						options?.timeoutMs ?? 3000,
						3000 - (Date.now() - rpcWall),
						3000 - (performance.now() - rpcMono),
					),
				);
				if (timeoutMs < 1) {
					return unavailable();
				}
				const value = await Reflect.apply(method, runtime, [
					handle,
					command,
					{ timeoutMs },
				]);
				fresh();
				await readCurrent(owner, fresh);
				fresh();
				return value;
			},
		};
	};
	const rpc = (
		owner: Owner,
		check: () => void,
		authority?: { expiresAt: number; monotonicEnd: number },
	) => {
		const window = Object.freeze({ wall: Date.now(), mono: performance.now() });
		// Fresh Source proofs must not renew the already-signed provision grant.
		const checkAuthority = () => {
			check();
			if (
				authority &&
				(Date.now() >= authority.expiresAt ||
					performance.now() >= authority.monotonicEnd)
			) {
				return unavailable();
			}
		};
		return {
			window,
			port: new PrivateBoatRecipientRuntime(
				guardedRuntime(owner, checkAuthority, window.wall, window.mono),
				bundle,
				{
					trust: executionRegistrationPublicTrust(owner.issuer),
					operatorOrigin: operator.operatorOrigin,
				},
			),
		};
	};
	const provision = async (
		...args: [ExecutionLedgerScope, string]
	): Promise<ExecutionRootTransportJournal> => {
		const enteredWall = Date.now(),
			enteredMono = performance.now();
		if (args.length !== 2) {
			return unavailable();
		}
		executionSignedBytes(args);
		const scope = scopeSchema.parse(args[0]),
			attemptId = id.parse(args[1]),
			ownerKey = keyFor(scope, attemptId);
		for (const [key, prior] of owners) {
			if (
				enteredWall >= prior.journal.readExpiresAt ||
				enteredMono >= prior.readEnd
			) {
				owners.delete(key);
			}
		}
		if (owners.has(ownerKey) || owners.size >= 256) {
			return unavailable();
		}
		let finalGrantTime: (() => void) | undefined;
		let owner: Owner | undefined,
			closed = false,
			timer: ReturnType<typeof setTimeout> | undefined;
		const check = () => {
			if (owner) {
				checkOwner(owner, true);
			}
			if (
				closed ||
				Date.now() < enteredWall ||
				performance.now() < enteredMono ||
				Date.now() - enteredWall >= 30000 ||
				performance.now() - enteredMono >= 30000
			) {
				return unavailable();
			}
			assertLock(scope);
			if (owner) {
				checkOwner(owner, true);
			}
		};
		try {
			const work = store.withAllocationLock(scope, async () => {
				check();
				const parentRaw = await store.allocation(scope);
				check();
				const attemptRaw = await store.attempt(scope, attemptId);
				check();
				if (!parentRaw || !attemptRaw) {
					return unavailable();
				}
				const allocation = executionAllocationRecordSchema.parse(parentRaw),
					attempt = executionAttemptRecordSchema.parse(attemptRaw);
				assertExecutionWorkspaceRecoveryBinding(attempt);
				const issuerRaw = await store.issuer(
					scope.organizationId,
					scope.projectId,
					allocation.issuerId,
				);
				check();
				if (!issuerRaw) {
					return unavailable();
				}
				const issuer = trustedExecutionIssuerSchema.parse(issuerRaw),
					ready = attempt.journal.controllerReadyEvidence,
					install = attempt.journal.slots["controller-install"];
				if (
					!executionAttemptMatchesAllocation(allocation, attempt) ||
					allocation.currentAttemptId !== attemptId ||
					allocation.status !== "open" ||
					!attempt.active ||
					attempt.status !== "controller-ready" ||
					attempt.provider !== "boat" ||
					!attempt.providerHandle ||
					attempt.journal.rootTransport !== undefined ||
					!ready ||
					install?.state !== "committed" ||
					attempt.journal.slots.create?.state !== "committed" ||
					issuer.status !== "active" ||
					issuer.organizationId !== scope.organizationId ||
					issuer.projectId !== scope.projectId ||
					issuer.id !== allocation.issuerId ||
					issuer.trustedBackendOwnerId !== allocation.trustedBackendOwnerId ||
					issuer.backendPrincipalId !==
						attempt.binding.source.backendPrincipalId ||
					attempt.binding.platformControllerSha256 !== material.sha256 ||
					enteredWall >= allocation.originalExecutionExpiresAt ||
					Object.values(attempt.journal.slots).some(
						(slot) => slot?.state === "intent" || slot?.state === "unknown",
					) ||
					(attempt.journal.controlClaims ?? []).some(
						(claim) => claim.state === "intent" || claim.state === "unknown",
					)
				) {
					return unavailable();
				}
				const bootstrap = {
					trust: executionRegistrationPublicTrust(issuer),
					operatorOrigin: operator.operatorOrigin,
				};
				if (
					install.requestHash !==
					executionBundledControllerInstallRequestHash(
						allocation,
						attempt,
						bundle,
						bootstrap,
					)
				) {
					return unavailable();
				}
				const target = rootBootTargetSchema.parse({
					organizationId: scope.organizationId,
					projectId: scope.projectId,
					allocationId: allocation.id,
					attemptId,
					epoch: attempt.epoch,
					bootId: attempt.bootId,
					physicalSandboxId: attempt.physicalSandboxId,
					assignedScopeHash: attempt.assignedScopeHash,
					platformControllerSha256: material.sha256,
					rootBootId: ready.subject.rootBootId,
					controllerInstanceId: ready.subject.controllerInstanceId,
					originalExecutionExpiresAt: allocation.originalExecutionExpiresAt,
				});
				const signers = await loadControllerSigners(issuer);
				check();
				if (!signers) {
					return unavailable();
				}
				const client = new ExecutionProofClient({
					origin: issuer.publicMetadata.backendOrigin,
					requestSigner: signers.request,
					readCurrentTrust: async () => {
						check();
						const current = await store.issuer(
							scope.organizationId,
							scope.projectId,
							issuer.id,
						);
						check();
						if (!same(current, issuer)) {
							return unavailable();
						}
						return executionRegistrationPublicTrust(issuer);
					},
				});
				const subject = attempt.binding.source,
					proof = await client.request(
						"originalAdmissionReceiptId" in subject
							? "initial-admission"
							: "recovery-admission",
						subject,
					);
				check();
				const challenge = randomBytes(32).toString("base64url"),
					deliveryExpiresAt = Math.min(
						enteredWall + 30000,
						proof.expiresAt,
						allocation.originalExecutionExpiresAt,
					);
				const journal = executionRootTransportJournalSchema.parse({
					schemaVersion: 1,
					intentId: randomUUID(),
					ownerBootId,
					provider: "boat",
					providerHandle: attempt.providerHandle,
					target,
					controllerInstallRequestHash: install.requestHash,
					protectedBootstrapSha256: sha(executionSignedBytes(bootstrap)),
					initialIssuerHash: executionCanonicalHash(
						"root-transport-initial-issuer",
						issuer,
					),
					recipientChallengeHash: executionCanonicalHash(
						"root-transport-challenge",
						challenge,
					),
					initialSourceProofHash: executionCanonicalHash(
						"root-transport-source-proof",
						proof,
					),
					initialSourceNotAfter: proof.expiresAt,
					createdAt: enteredWall,
					deliveryExpiresAt,
					readExpiresAt: allocation.originalExecutionExpiresAt,
					state: "observing",
				});
				owner = {
					scope,
					allocation,
					attempt,
					issuer,
					journal,
					busy: true,
					startedMono: enteredMono,
					readEnd:
						enteredMono + allocation.originalExecutionExpiresAt - enteredWall,
					lastWall: enteredWall,
					lastMono: enteredMono,
					invalid: false,
					phase: "pending",
				};
				if (owners.has(ownerKey) || owners.size >= 256) {
					return unavailable();
				}
				owners.set(ownerKey, owner);
				await persist(owner, journal, check);
				await readCurrent(owner, check);
				check();
				const observationCall = rpc(owner, check),
					observation = await observationCall.port.observe(
						allocation,
						owner.attempt,
						challenge,
						observationCall.window,
					);
				check();
				const {
					signers: currentSigners,
					proof: currentProof,
					monotonicEnd: sourceProofEnd,
					assertFresh: assertSourceFresh,
				} = await admission(owner, check);
				check();
				assertSourceFresh();
				const signingKey = currentSigners.evidence;
				const context = {
					protocol: "ploy-root-transport:v1" as const,
					purpose: "root-control-read" as const,
					target,
					rootProcess: observation.rootProcess,
					registration: {
						controllerRegistrationId: ready.subject.controllerRegistrationId,
						registrationRevision: ready.registrationRevision,
						backendDeploymentId: issuer.backendDeploymentId,
					},
					recipientPublicKeySha256: observation.recipient.publicKeySha256,
					provisionId: observation.recipient.provisionId,
					operatorOrigin: operator.operatorOrigin,
				};
				const issuedAt = Date.now(),
					expiresAt = Math.min(
						deliveryExpiresAt,
						currentProof.expiresAt,
						observation.observedAt + 30000,
					);
				const evidence = signPlatformRootRecipientEvidence(
					{
						version: 1,
						authorityClass: "platform-root-recipient-evidence",
						purpose: "execution-root-transport",
						audience: `ploy:root-transport:${issuer.backendDeploymentId}:v1`,
						platformIssuerId: signingKey.issuerId,
						keyId: signingKey.keyId,
						keyRevision: signingKey.keyRevision,
						registryRevision: signingKey.registryRevision,
						backendDeploymentId: issuer.backendDeploymentId,
						observation,
						observationHash: rootRecipientObservationHash(observation),
						controllerRegistrationId: ready.subject.controllerRegistrationId,
						registrationRevision: ready.registrationRevision,
						providerObservationReceiptId: randomUUID(),
						issuedAt,
						expiresAt,
					},
					signingKey.privateKey,
				);
				let ticket: Buffer | undefined;
				let envelope: ReturnType<typeof sealRootTransportTicket>,
					ticketHash: string;
				try {
					ticket = randomBytes(32);
					ticketHash = sha(ticket);
					envelope = sealRootTransportTicket(
						ticket,
						context,
						evidence,
						ready,
						bootstrap.trust,
						Date.now(),
					);
				} finally {
					ticket?.fill(0);
				}
				check();
				const grantWindow = {
					expiresAt,
					monotonicEnd: Math.min(
						sourceProofEnd,
						performance.now() + expiresAt - Date.now(),
					),
				};
				finalGrantTime = () => {
					if (
						Date.now() >= grantWindow.expiresAt ||
						performance.now() >= grantWindow.monotonicEnd
					) {
						return unavailable();
					}
				};
				const checkProvision = () => {
					check();
					finalGrantTime!();
				};
				assertSourceFresh();
				const grant = signPlatformRootTransportProvisionGrant(
					{
						version: 1,
						authorityClass: "platform-root-transport-provision",
						purpose: "execution-root-transport",
						audience: evidence.audience,
						platformIssuerId: signingKey.issuerId,
						keyId: signingKey.keyId,
						keyRevision: signingKey.keyRevision,
						registryRevision: signingKey.registryRevision,
						backendDeploymentId: issuer.backendDeploymentId,
						context,
						recipientEvidenceHash: rootRecipientEvidenceHash(evidence),
						envelopeHash: rootTransportProvisionEnvelopeHash(envelope),
						issuedAt: Date.now(),
						expiresAt,
					},
					signingKey.privateKey,
				);
				check();
				const prepared = executionRootTransportJournalSchema.parse({
					...journal,
					state: "prepared",
					prepared: {
						context,
						rootObservedAt: observation.observedAt,
						observationHash: rootRecipientObservationHash(observation),
						recipientEvidenceHash: rootRecipientEvidenceHash(evidence),
						envelopeHash: grant.envelopeHash,
						grantSha256: sha(executionSignedBytes(grant)),
						ticketHash,
						preparedAt: Date.now(),
					},
				});
				await persist(owner, prepared, checkProvision);
				await readCurrent(owner, checkProvision);
				checkProvision();
				const provisionCall = rpc(owner, checkProvision, grantWindow),
					receipt = await provisionCall.port.provision(
						allocation,
						owner.attempt,
						{ envelope, evidence, grant, ready },
						{
							provisionId: context.provisionId,
							envelopeHash: grant.envelopeHash,
							ticketHash,
						},
						provisionCall.window,
					);
				check();
				const committed = executionRootTransportJournalSchema.parse({
					...prepared,
					state: "committed",
					receipt,
					receiptObservedAt: Date.now(),
				});
				await persist(owner, committed, checkProvision);
				await readCurrent(owner, checkProvision);
				checkProvision();
				return structuredClone(committed);
			});
			const result = await Promise.race([
				work,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() => {
							closed = true;
							reject(
								new ExecutionAuthorityError(
									"EXECUTION_ROOT_TICKET_UNAVAILABLE",
								),
							);
						},
						Math.max(0, 30000 - (performance.now() - enteredMono)),
					);
				}),
			]);
			if (!owner || closed || !finalGrantTime) {
				return unavailable();
			}
			checkOwner(owner, true, false);
			finalGrantTime();
			owner.phase = "acknowledged";
			return result;
		} catch {
			closed = true;
			if (owner) {
				owner.phase = "unknown";
				await markUnknown(owner);
			}
			return unavailable();
		} finally {
			closed = true;
			if (owner) {
				owner.busy = false;
			}
			if (timer) {
				clearTimeout(timer);
			}
		}
	};
	const readCompleted = async (
		...args: [ExecutionLedgerScope, string]
	): Promise<ExecutionRootTransportJournal> => {
		const wall = Date.now(),
			mono = performance.now();
		if (args.length !== 2) {
			return unavailable();
		}
		executionSignedBytes(args);
		const scope = scopeSchema.parse(args[0]),
			attemptId = id.parse(args[1]),
			owner = owners.get(keyFor(scope, attemptId));
		if (
			!owner ||
			owner.busy ||
			!("prepared" in owner.journal) ||
			!owner.journal.prepared ||
			owner.phase !== "unknown"
		) {
			return unavailable();
		}
		owner.busy = true;
		let finalReadTime: (() => void) | undefined;
		let closed = false,
			timer: ReturnType<typeof setTimeout> | undefined;
		const assertReadTime = () => {
			const now = Date.now(),
				currentMono = performance.now();
			if (
				closed ||
				!Number.isSafeInteger(wall) ||
				!Number.isFinite(mono) ||
				!Number.isSafeInteger(now) ||
				!Number.isFinite(currentMono) ||
				now < wall ||
				currentMono < mono ||
				now - wall >= 3000 ||
				currentMono - mono >= 3000
			) {
				return unavailable();
			}
		};
		const check = () => {
			checkOwner(owner, false);
			assertReadTime();
		};
		try {
			const work = store.withAllocationLock(scope, async () => {
				check();
				const readAdmission = await admission(owner, check);
				finalReadTime = readAdmission.assertTime;
				const checkRead = () => {
					check();
					readAdmission.assertFresh();
				};
				checkRead();
				if (
					!("prepared" in owner.journal) ||
					!owner.journal.prepared ||
					owner.phase !== "unknown"
				) {
					return unavailable();
				}
				const prepared = owner.journal.prepared;
				const call = rpc(owner, checkRead, {
						expiresAt: readAdmission.proof.expiresAt,
						monotonicEnd: readAdmission.monotonicEnd,
					}),
					completed = await call.port.readCompleted(
						owner.allocation,
						owner.attempt,
						{
							provisionId: prepared.context.provisionId,
							envelopeHash: prepared.envelopeHash,
							ticketHash: prepared.ticketHash,
						},
						call.window,
					);
				check();
				if (completed.state !== "committed") {
					return unavailable();
				}
				const committed =
					owner.journal.state === "committed"
						? owner.journal
						: executionRootTransportJournalSchema.parse({
								...owner.journal,
								state: "committed",
								receipt: completed.receipt,
								receiptObservedAt: Date.now(),
							});
				checkRead();
				if (owner.journal.state !== "committed") {
					await persist(owner, committed, checkRead);
				}
				await readCurrent(owner, checkRead);
				checkRead();
				return structuredClone(committed);
			});
			const result = await Promise.race([
				work,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() => {
							closed = true;
							reject(
								new ExecutionAuthorityError(
									"EXECUTION_ROOT_TICKET_UNAVAILABLE",
								),
							);
						},
						Math.max(0, 3000 - (performance.now() - mono)),
					);
				}),
			]);
			if (closed || !finalReadTime) {
				return unavailable();
			}
			checkOwner(owner, false, false);
			assertReadTime();
			finalReadTime();
			owner.phase = "acknowledged";
			return result;
		} catch {
			closed = true;
			owner.phase = "unknown";
			await markUnknown(owner);
			return unavailable();
		} finally {
			closed = true;
			owner.busy = false;
			if (timer) {
				clearTimeout(timer);
			}
		}
	};
	return Object.freeze({
		provision: async (...args: Parameters<typeof provision>) => {
			try {
				return await provision(...args);
			} catch {
				return unavailable();
			}
		},
		readCompleted: async (...args: Parameters<typeof readCompleted>) => {
			try {
				return await readCompleted(...args);
			} catch {
				return unavailable();
			}
		},
	});
}
