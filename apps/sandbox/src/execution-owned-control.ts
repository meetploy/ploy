import { performance } from "node:perf_hooks";

import {
	ExecutionAuthorityError,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionCanonicalHash,
	executionSignedBytes,
	executionControlStage,
	trustedExecutionIssuerSchema,
} from "@meetploy/sandbox-core";
import { OwnedExecutionControlClaimReceiver } from "@meetploy/sandbox-core/private-control-claim";

import { executionLedgerStore } from "./execution-ledger-store.js";

import type { ExecutionLedgerScope } from "@meetploy/sandbox-core";
import type {
	CapturedExecutionControlBirth,
	ExecutionControlReceiverOptions,
} from "@meetploy/sandbox-core/private-control-claim";

export interface PrivateOwnedControlOptions {
	loadRequestSigner: ExecutionControlReceiverOptions["loadRequestSigner"];
	/** Trusted server transport composition / synthetic fixtures, never request JSON. */
	transport?: typeof fetch;
}
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_OWNED_CONTROL_UNAVAILABLE");
}
function same(a: unknown, b: unknown): boolean {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
function originalWindow(
	b: CapturedExecutionControlBirth,
	source: boolean,
): void {
	const wall = Date.now(),
		mono = performance.now(),
		w = b.window;
	const end = Math.min(
		w.deadline,
		b.claim.authorityExpiresAt,
		b.request.assertion.expiresAt,
		b.allocation.originalExecutionExpiresAt,
	);
	if (
		!Number.isSafeInteger(wall) ||
		!Number.isFinite(mono) ||
		wall < w.wallStart ||
		wall >= end ||
		mono < w.monotonicStart ||
		mono - w.monotonicStart >= end - w.wallStart
	) {
		unavailable();
	}
	if (
		source &&
		(wall < w.sourceWallStart ||
			wall >= w.expiresAt ||
			mono < w.sourceMonotonicStart ||
			mono - w.sourceMonotonicStart >=
				Math.min(250, w.expiresAt - w.sourceWallStart))
	) {
		unavailable();
	}
}
/** Actual Host-store provenance ONLY. No SDK/HTTP export, ACTIVE handle, Root permit or effect dispatcher. */
export class PrivateOwnedExecutionControlService {
	readonly #receiver: OwnedExecutionControlClaimReceiver;
	readonly #pending = new WeakMap<object, CapturedExecutionControlBirth>();
	public constructor(options: PrivateOwnedControlOptions) {
		const d = Object.getOwnPropertyDescriptors(options),
			keys = Reflect.ownKeys(d);
		if (
			keys.some((k) => k !== "loadRequestSigner" && k !== "transport") ||
			!Object.hasOwn(d, "loadRequestSigner") ||
			!Object.hasOwn(d.loadRequestSigner, "value") ||
			typeof d.loadRequestSigner.value !== "function" ||
			(d.transport &&
				(!Object.hasOwn(d.transport, "value") ||
					typeof d.transport.value !== "function"))
		) {
			unavailable();
		}
		this.#receiver = new OwnedExecutionControlClaimReceiver({
			store: executionLedgerStore,
			loadRequestSigner: options.loadRequestSigner,
			transport: options.transport,
		});
	}
	public async claim(raw: unknown): Promise<object> {
		const marker = await this.#receiver.claim(raw),
			birth = this.#receiver.take(marker);
		originalWindow(birth, true);
		const s = birth.request.assertion.pin.subject,
			scope: ExecutionLedgerScope = {
				organizationId: s.organizationId,
				projectId: s.projectId,
				allocationId: s.allocationId,
			};
		let closed = false,
			timer: ReturnType<typeof setTimeout> | undefined;
		const check = () => {
			if (closed) {
				unavailable();
			}
			originalWindow(birth, true);
		};
		const remaining = () =>
			Math.min(
				birth.window.expiresAt - Date.now(),
				Math.min(250, birth.window.expiresAt - birth.window.sourceWallStart) -
					(performance.now() - birth.window.sourceMonotonicStart),
				birth.window.deadline - Date.now(),
				birth.window.deadline -
					birth.window.wallStart -
					(performance.now() - birth.window.monotonicStart),
			);
		try {
			const expired = new Promise<never>((_, reject) => {
				const wake = () => {
					if (closed) {
						return;
					}
					try {
						check();
						const left = remaining();
						if (left > 0) {
							timer = setTimeout(wake, Math.max(0, left));
							return;
						}
					} catch {}
					closed = true;
					reject(
						new ExecutionAuthorityError("EXECUTION_OWNED_CONTROL_UNAVAILABLE"),
					);
				};
				timer = setTimeout(wake, Math.max(0, remaining()));
			});
			const operation = executionLedgerStore.withAllocationLock(
				scope,
				async () => {
					const current = () => {
						check();
						if (!executionLedgerStore.assertAllocationLock) {
							unavailable();
						}
						executionLedgerStore.assertAllocationLock(scope);
						check();
					};
					current();
					const parentRaw = await executionLedgerStore.allocation(scope);
					current();
					const attemptRaw = await executionLedgerStore.attempt(
						scope,
						s.attemptId,
					);
					current();
					const issuerRaw = await executionLedgerStore.issuer(
						scope.organizationId,
						scope.projectId,
						birth.issuer.id,
					);
					current();
					if (!parentRaw || !attemptRaw || !issuerRaw) {
						unavailable();
					}
					const parent = executionAllocationRecordSchema.parse(parentRaw),
						attempt = executionAttemptRecordSchema.parse(attemptRaw),
						issuer = trustedExecutionIssuerSchema.parse(issuerRaw);
					if (
						parent.status !== "held" ||
						!same(parent, { ...birth.allocation, status: "held" }) ||
						!same(attempt, birth.after) ||
						!same(issuer, birth.issuer) ||
						attempt.casRevision !== birth.before.casRevision + 1 ||
						attempt.casRevision !== birth.receipt.claimCasRevision ||
						!attempt.active ||
						parent.currentAttemptId !== attempt.id ||
						!attempt.providerHandle
					) {
						unavailable();
					}
					const claims = (attempt.journal.controlClaims ?? []).filter(
							(c) => c.state !== "committed",
						),
						stage = executionControlStage[birth.claim.action];
					if (
						claims.length !== 1 ||
						!same(claims[0], birth.claim) ||
						birth.claim.state !== "intent" ||
						birth.claim.executionAssertionHash !==
							executionCanonicalHash(
								"execution-control-assertion",
								birth.request.assertion,
							) ||
						birth.claim.requestHash !== birth.request.assertion.requestHash ||
						birth.claim.planOperationId !== birth.sourcePlan.operationId ||
						birth.claim.planRevision !== birth.sourcePlan.planRevision ||
						birth.claim.planHash !== birth.sourcePlan.planHash
					) {
						unavailable();
					}
					if (stage !== null) {
						const own = attempt.journal.slots[stage];
						if (
							own?.state !== "intent" ||
							own.requestHash !== birth.claim.requestHash ||
							own.idempotencyKey !== birth.claim.idempotencyKey
						) {
							unavailable();
						}
					}
					for (const [name, slot] of Object.entries(attempt.journal.slots)) {
						if (slot && name !== stage && slot.state !== "committed") {
							unavailable();
						}
					}
					current();
				},
			);
			await Promise.race([operation, expired]);
			check();
			const handle = Object.freeze({});
			this.#pending.set(handle, birth);
			return handle;
		} finally {
			closed = true;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}
	/** Consumes pending private context only. The next producer still MUST establish fresh current Root/Source per-use authority before any effect. */
	public consumePending(handle: object): CapturedExecutionControlBirth {
		const birth = this.#pending.get(handle);
		this.#pending.delete(handle);
		if (!birth) {
			unavailable();
		}
		originalWindow(birth, true);
		return birth;
	}
	public close(handle: object): void {
		this.#pending.delete(handle);
	}
}
