import {
	ExecutionAuthorityError,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionAttemptMatchesAllocation,
	executionCanonicalHash,
	trustedExecutionIssuerSchema,
	ExecutionRootAuthorizationGate,
	executionRootAuthorizationPinSchema,
	issueExecutionRootSnapshot,
	assertExecutionWorkspaceRecoveryBinding,
} from "@meetploy/sandbox-core";
import { rootTransportHoldsAllocation } from "@meetploy/sandbox-core/private-root-custody";

import { loadControllerSigners } from "./execution-controller-service.js";
import { executionGrowthLedgerStore } from "./execution-ledger-store.js";
import { assertNativeResourceOwnerGrowth } from "./execution-resource-owner-preflight.js";

import type { PrivateExecutionControllerServiceOptions } from "./execution-controller-service.js";
import type {
	ExecutionLedgerScope,
	ExecutionLedgerStore,
	ExecutionRootAuthorizationPin,
	ExecutionRootPermit,
} from "@meetploy/sandbox-core";

export interface PrivateRootPlatformOptions {
	store: ExecutionLedgerStore;
	loadSigners: PrivateExecutionControllerServiceOptions["loadSigners"];
	transport?: typeof fetch;
	clock?: () => number;
	monotonic?: () => number;
}
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_ROOT_AUTHORIZATION_INVALID");
}

/** Platform-side adapter ONLY. No command codec, remote Root channel, HTTP route or execution dispatch.
 * Caller pins/hash must already come from an authenticated backend invocation; metadata is NOT a grant.
 */
export class PrivateExecutionRootPlatform {
	public constructor(private readonly options: PrivateRootPlatformOptions) {}
	private async authorizeWithinBudget(
		rawPin: ExecutionRootAuthorizationPin,
		requestHash: string,
		assertBudget: () => void,
	): Promise<ExecutionRootPermit> {
		const pin = executionRootAuthorizationPinSchema.parse(rawPin);
		const scope: ExecutionLedgerScope = Object.freeze({
			organizationId: pin.subject.organizationId,
			projectId: pin.subject.projectId,
			allocationId: pin.subject.allocationId,
		});
		const lock = this.options.store.assertAllocationLock;
		if (!lock) {
			return unavailable();
		}
		const assertLock = () => {
			assertBudget();
			Reflect.apply(lock, this.options.store, [scope]);
			assertBudget();
		};
		const readCurrent = async (signal?: AbortSignal) => {
			assertBudget();
			if (signal?.aborted) {
				return unavailable();
			}
			const state = await this.options.store.withAllocationLock(
				scope,
				async () => {
					assertLock();
					const parentRaw = await this.options.store.allocation(scope);
					assertLock();
					const attemptRaw = await this.options.store.attempt(
						scope,
						pin.subject.attemptId,
					);
					assertLock();
					const issuerRaw = await this.options.store.issuer(
						scope.organizationId,
						scope.projectId,
						pin.issuerId,
					);
					assertLock();
					if (!parentRaw || !attemptRaw || !issuerRaw || signal?.aborted) {
						return unavailable();
					}
					const parent = executionAllocationRecordSchema.parse(parentRaw),
						attempt = executionAttemptRecordSchema.parse(attemptRaw),
						issuer = trustedExecutionIssuerSchema.parse(issuerRaw);
					assertExecutionWorkspaceRecoveryBinding(attempt);
					const evidence = attempt.journal.controllerReadyEvidence;
					const install = attempt.journal.slots["controller-install"];
					if (
						!executionAttemptMatchesAllocation(parent, attempt) ||
						parent.status === "closed" ||
						!attempt.active ||
						!attempt.providerHandle ||
						rootTransportHoldsAllocation(attempt.journal.rootTransport) ||
						parent.currentAttemptId !== attempt.id ||
						parent.casRevision !== pin.allocationCasRevision ||
						attempt.casRevision !== pin.attemptCasRevision ||
						issuer.status !== "active" ||
						issuer.id !== parent.issuerId ||
						issuer.issuerRevision !== pin.issuerRevision ||
						issuer.keyRevision !== pin.keyRevision ||
						issuer.issuerRevision !== pin.revocationRevision ||
						!evidence ||
						install?.state !== "committed" ||
						(attempt.journal.controlClaims ?? []).some(
							(claim) =>
								claim.state === "unknown" ||
								(claim.state === "intent" &&
									(claim.claimedAt > (this.options.clock ?? Date.now)() ||
										claim.authorityExpiresAt <=
											(this.options.clock ?? Date.now)() ||
										claim.requestHash !== requestHash ||
										claim.action !== pin.subject.executionAction)),
						) ||
						install.evidenceHash !==
							executionCanonicalHash("controller-ready-evidence", evidence) ||
						executionCanonicalHash("root-installed-controller", evidence) !==
							executionCanonicalHash(
								"root-installed-controller",
								pin.subject.controllerReadyEvidence,
							) ||
						Object.values(attempt.journal.slots).some(
							(slot) => slot?.state === "unknown",
						) ||
						[
							"reserved",
							"allocating",
							"unknown",
							"failed",
							"erasing",
							"erased",
						].includes(attempt.status) ||
						(this.options.clock ?? Date.now)() >=
							parent.originalExecutionExpiresAt
					) {
						return unavailable();
					}
					const keys = issuer.publicMetadata.keys.filter(
						(key) =>
							key.status === "active" &&
							key.role === "controller-evidence" &&
							key.issuerId === evidence.platformIssuerId &&
							key.keyId === evidence.keyId &&
							key.keyRevision === evidence.keyRevision &&
							key.registryRevision === evidence.registryRevision &&
							key.backendDeploymentId === evidence.backendDeploymentId &&
							key.organizationId === scope.organizationId &&
							key.projectId === scope.projectId,
					);
					if (keys.length !== 1) {
						return unavailable();
					}
					assertLock();
					return { key: keys[0], evidence };
				},
			);
			if (signal?.aborted) {
				return unavailable();
			}
			assertBudget();
			return state;
		};
		const installed = await readCurrent();
		const gate = new ExecutionRootAuthorizationGate({
			trustedKey: installed.key,
			installedController: installed.evidence,
			clock: this.options.clock,
			monotonic: this.options.monotonic,
			readCurrentKey: async (signal) => (await readCurrent(signal)).key,
			requestSnapshot: async (request, signal) => {
				if (signal.aborted) {
					return unavailable();
				}
				assertBudget();
				const result = await issueExecutionRootSnapshot(request, {
					store: this.options.store,
					clock: this.options.clock,
					transport: this.options.transport,
					loadSigners: async (issuer) => {
						const signers = await this.options.loadSigners(issuer);
						assertLock();
						return signers
							? { request: signers.request, snapshot: signers.evidence }
							: null;
					},
				});
				if (signal.aborted) {
					return unavailable();
				}
				assertBudget();
				return result;
			},
		});
		return await gate.authorize(pin, requestHash);
	}

	public async authorizeTrustedOperation(
		pin: ExecutionRootAuthorizationPin,
		requestHash: string,
	): Promise<ExecutionRootPermit> {
		const clock = this.options.clock ?? Date.now;
		const monotonic = this.options.monotonic ?? (() => performance.now());
		const wallStart = clock(),
			started = monotonic();
		const generation = Symbol();
		let scopeKey: string | undefined;
		let closed = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const invalidate = (): never => {
			closed = true;
			if (
				scopeKey !== undefined &&
				this.authorizations.get(scopeKey)?.generation === generation
			) {
				this.authorizations.delete(scopeKey);
			}
			return unavailable();
		};
		const assertBudget = () => {
			const wall = clock(),
				elapsed = monotonic() - started;
			if (
				closed ||
				scopeKey === undefined ||
				this.authorizations.get(scopeKey)?.generation !== generation ||
				!Number.isSafeInteger(wall) ||
				!Number.isSafeInteger(wallStart) ||
				wall < wallStart ||
				wall - wallStart >= 250 ||
				!Number.isFinite(elapsed) ||
				elapsed < 0 ||
				elapsed >= 250
			) {
				return invalidate();
			}
		};
		try {
			const parsed = executionRootAuthorizationPinSchema.parse(pin);
			scopeKey = executionCanonicalHash("root-platform-scope", {
				organizationId: parsed.subject.organizationId,
				projectId: parsed.subject.projectId,
				allocationId: parsed.subject.allocationId,
			});
			if (!Number.isSafeInteger(wallStart) || !Number.isFinite(started)) {
				this.authorizations.delete(scopeKey);
				return unavailable();
			}
			for (const [key, entry] of this.authorizations) {
				if (wallStart >= entry.expiresAt || started >= entry.expiresMonotonic) {
					this.authorizations.delete(key);
				}
			}
			// Refuse a new scope at capacity; unrelated requests must never evict live permits.
			if (
				!this.authorizations.has(scopeKey) &&
				this.authorizations.size >= 256
			) {
				return unavailable();
			}
			this.authorizations.set(scopeKey, {
				generation,
				expiresAt: Math.min(wallStart + 250, parsed.subject.executionExpiresAt),
				expiresMonotonic: started + 250,
			});
			assertBudget();
			const timeout = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					closed = true;
					reject(
						new ExecutionAuthorityError("EXECUTION_ROOT_AUTHORIZATION_INVALID"),
					);
				}, 250);
			});
			const permit = await Promise.race([
				this.authorizeWithinBudget(parsed, requestHash, assertBudget),
				timeout,
			]);
			assertBudget();
			return Object.freeze({
				assertFresh: () => {
					assertBudget();
					permit.assertFresh();
				},
			});
		} catch {
			return invalidate();
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}

	private readonly authorizations = new Map<
		string,
		{ generation: symbol; expiresAt: number; expiresMonotonic: number }
	>();
}

/** Real persisted current registry + signed Source HTTP composition, deliberately unmounted. */
export function createPrivateExecutionRootPlatform(): PrivateExecutionRootPlatform {
	return new NativeOwnerCheckedRootPlatform({
		store: executionGrowthLedgerStore,
		loadSigners: loadControllerSigners,
	});
}
class NativeOwnerCheckedRootPlatform extends PrivateExecutionRootPlatform {
	public override async authorizeTrustedOperation(
		pin: ExecutionRootAuthorizationPin,
		requestHash: string,
	): ReturnType<PrivateExecutionRootPlatform["authorizeTrustedOperation"]> {
		const parsed = executionRootAuthorizationPinSchema.parse(pin);
		await assertNativeResourceOwnerGrowth(
			{
				organizationId: parsed.subject.organizationId,
				projectId: parsed.subject.projectId,
				allocationId: parsed.subject.allocationId,
			},
			parsed.subject.attemptId,
		);
		return await super.authorizeTrustedOperation(parsed, requestHash);
	}
}
