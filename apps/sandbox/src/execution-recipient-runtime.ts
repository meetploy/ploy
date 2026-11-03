import { createHash, randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionActorSubjectSchema,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionAttemptMatchesAllocation,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	shellQuote,
	verifyExecutionSignature,
} from "@meetploy/sandbox-core";
import { rootTransportProvisionEnvelopeHash } from "@meetploy/sandbox-core/root-provision";
import {
	rootBootTargetSchema,
	rootRecipientEvidenceHash,
} from "@meetploy/sandbox-core/root-transport";

import { executionBundledControllerInstallRequestHash } from "./execution-bundled-controller-runtime.js";
import { executionControllerBundleMaterial } from "./execution-controller-bundle.js";
import { executionGuestControllerPublicBootstrapSchema } from "./execution-guest-controller-main.js";
import {
	executionGuestRpcRequestSchema,
	executionGuestRpcResponseSchema,
	EXECUTION_GUEST_RPC_REQUEST_BYTES,
	EXECUTION_GUEST_RPC_RESPONSE_BYTES,
} from "./execution-guest-rpc.js";

import type { BoatRuntime } from "./boat-runtime.js";
import type { ExecutionControllerBundle } from "./execution-controller-bundle.js";
import type {
	ExecutionGuestRpcRequest,
	ExecutionGuestRpcResponse,
} from "./execution-guest-rpc.js";
import type {
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
} from "@meetploy/sandbox-core";
import type { RootRecipientObservation } from "@meetploy/sandbox-core/root-transport";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const expectedReceiptSchema = z
	.object({
		provisionId: z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),
		envelopeHash: hash,
		ticketHash: hash,
	})
	.strict();
export type OwnedRecipientReceiptPins = Readonly<
	z.infer<typeof expectedReceiptSchema>
>;
export interface RecipientIoWindow {
	readonly wall: number;
	readonly mono: number;
}
type ProvisionPayload = Extract<
	ExecutionGuestRpcRequest,
	{ operation: "provision" }
>["payload"];
type CommittedReceipt = Extract<
	ExecutionGuestRpcResponse,
	{ operation: "provision" }
>["result"]["receipt"];
type CompletedRead = Extract<
	ExecutionGuestRpcResponse,
	{ operation: "read-completed" }
>["result"];
function unknown(): never {
	throw new ExecutionAuthorityError("EXECUTION_RECIPIENT_IO_UNKNOWN");
}
function same(a: unknown, b: unknown): boolean {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
function windowFor(
	raw: RecipientIoWindow | undefined,
	wall: number,
	mono: number,
): RecipientIoWindow {
	if (
		!Number.isSafeInteger(wall) ||
		wall < 0 ||
		!Number.isFinite(mono) ||
		mono < 0
	) {
		return unknown();
	}
	if (raw === undefined) {
		return Object.freeze({ wall, mono });
	}
	if (
		!raw ||
		Object.getPrototypeOf(raw) !== Object.prototype ||
		Reflect.ownKeys(raw).length !== 2
	) {
		return unknown();
	}
	const fields = Object.getOwnPropertyDescriptors(raw);
	if (
		Object.keys(fields).sort().join(",") !== "mono,wall" ||
		!Object.hasOwn(fields.wall, "value") ||
		!Object.hasOwn(fields.mono, "value")
	) {
		return unknown();
	}
	const originalWall = fields.wall.value as number,
		originalMono = fields.mono.value as number;
	if (
		!Number.isSafeInteger(originalWall) ||
		originalWall < 0 ||
		originalWall > wall ||
		!Number.isFinite(originalMono) ||
		originalMono < 0 ||
		originalMono > mono
	) {
		return unknown();
	}
	return Object.freeze({ wall: originalWall, mono: originalMono });
}
/** Fixed provider IO ONLY, never current Source authority, a ticket issuer, Root permit or a caller-command/config oracle. The actual producer must own and recheck real rows/locks/Source at every SDK use. */
export class PrivateBoatRecipientRuntime {
	readonly #bootstrap: z.infer<
		typeof executionGuestControllerPublicBootstrapSchema
	>;
	public constructor(
		private readonly runtime: Pick<
			BoatRuntime,
			"name" | "inspectState" | "writeFile" | "exec"
		>,
		private readonly bundle: ExecutionControllerBundle,
		publicBootstrap: unknown,
	) {
		executionControllerBundleMaterial(bundle);
		executionSignedBytes(publicBootstrap);
		this.#bootstrap =
			executionGuestControllerPublicBootstrapSchema.parse(publicBootstrap);
	}
	private target(
		allocationRaw: ExecutionAllocationRecord,
		attemptRaw: ExecutionAttemptRecord,
	) {
		const allocation = executionAllocationRecordSchema.parse(allocationRaw),
			attempt = executionAttemptRecordSchema.parse(attemptRaw),
			material = executionControllerBundleMaterial(this.bundle),
			ready = attempt.journal.controllerReadyEvidence,
			install = attempt.journal.slots["controller-install"],
			trust = this.#bootstrap.trust;
		if (
			!executionAttemptMatchesAllocation(allocation, attempt) ||
			allocation.currentAttemptId !== attempt.id ||
			allocation.status === "closed" ||
			!attempt.active ||
			attempt.status !== "controller-ready" ||
			!attempt.providerHandle ||
			attempt.provider !== "boat" ||
			attempt.binding.platformControllerSha256 !== material.sha256 ||
			attempt.journal.slots.create?.state !== "committed" ||
			!ready ||
			install?.state !== "committed" ||
			install.completedAt === undefined ||
			install.completedAt > Date.now() ||
			install.receiptId !== ready.subject.controllerRegistrationId ||
			ready.observedAt > Date.now() ||
			ready.platformControllerSha256 !== material.sha256 ||
			ready.backendDeploymentId !== trust.backendDeploymentId ||
			install.evidenceHash !==
				executionCanonicalHash("controller-ready-evidence", ready) ||
			install.requestHash !==
				executionBundledControllerInstallRequestHash(
					allocation,
					attempt,
					this.bundle,
					this.#bootstrap,
				)
		) {
			return unknown();
		}
		const actor = executionActorSubjectSchema
			.strip()
			.parse(attempt.binding.source);
		const subject = {
			...actor,
			assignedScopeHash: attempt.assignedScopeHash,
			physicalSandboxId: attempt.physicalSandboxId,
			reservationIntentHash: attempt.binding.source.reservationIntentHash,
			parentContentHash: allocation.parentContentHash,
			parentContentRevision: allocation.parentContentRevision,
			executionExpiresAt: allocation.originalExecutionExpiresAt,
			applicationRuntimeSha256: attempt.binding.source.applicationRuntimeSha256,
			controllerInstanceId: ready.subject.controllerInstanceId,
			rootBootId: ready.subject.rootBootId,
			controllerRegistrationId: install.receiptId,
		};
		const keys = trust.keys.filter(
			(key) =>
				key.status === "active" &&
				key.role === "controller-evidence" &&
				key.issuerId === ready.platformIssuerId &&
				key.keyId === ready.keyId &&
				key.keyRevision === ready.keyRevision &&
				key.registryRevision === ready.registryRevision &&
				key.backendDeploymentId === trust.backendDeploymentId &&
				key.organizationId === allocation.organizationId &&
				key.projectId === allocation.projectId &&
				key.delegationHash === trust.delegationHash,
		);
		const { signature, ...signed } = ready;
		if (
			!same(ready.subject, subject) ||
			trust.allocationIssuerId !== allocation.issuerId ||
			trust.organizationId !== allocation.organizationId ||
			trust.projectId !== allocation.projectId ||
			trust.trustedBackendOwnerId !== allocation.trustedBackendOwnerId ||
			trust.backendPrincipalId !== actor.backendPrincipalId ||
			keys.length !== 1 ||
			!verifyExecutionSignature(signed, signature, keys[0].publicKey)
		) {
			return unknown();
		}
		return {
			allocation,
			attempt,
			ready,
			target: rootBootTargetSchema.parse({
				organizationId: allocation.organizationId,
				projectId: allocation.projectId,
				allocationId: allocation.id,
				attemptId: attempt.id,
				epoch: attempt.epoch,
				bootId: attempt.bootId,
				physicalSandboxId: attempt.physicalSandboxId,
				assignedScopeHash: attempt.assignedScopeHash,
				platformControllerSha256: material.sha256,
				rootBootId: subject.rootBootId,
				controllerInstanceId: subject.controllerInstanceId,
				originalExecutionExpiresAt: allocation.originalExecutionExpiresAt,
			}),
		};
	}
	private async call(
		allocation: ExecutionAllocationRecord,
		attempt: ExecutionAttemptRecord,
		operation: ExecutionGuestRpcRequest["operation"],
		payload: unknown,
		expectation: OwnedRecipientReceiptPins | undefined,
		originalWindow?: RecipientIoWindow,
	): Promise<ExecutionGuestRpcResponse> {
		const window = windowFor(originalWindow, Date.now(), performance.now());
		let closed = false,
			timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const context = this.target(allocation, attempt);
			let expiresAt = Math.min(
				window.wall + 3000,
				context.target.originalExecutionExpiresAt,
			);
			if (operation === "provision") {
				const p = payload as ProvisionPayload;
				executionSignedBytes(p);
				expiresAt = Math.min(
					expiresAt,
					p.grant.expiresAt,
					p.evidence.expiresAt,
				);
			}
			const request = executionGuestRpcRequestSchema.parse({
				version: 1,
				authorityClass: "root-transport-request",
				operation,
				target: context.target,
				challenge: randomBytes(32).toString("base64url"),
				issuedAt: window.wall,
				expiresAt,
				payload,
			});
			if (operation === "provision") {
				const p =
					request.operation === "provision" ? request.payload : unknown();
				if (
					!expectation ||
					!same(p.ready, context.ready) ||
					!same(p.envelope.context.target, context.target) ||
					!same(p.evidence.observation.target, context.target) ||
					p.envelope.context.operatorOrigin !==
						this.#bootstrap.operatorOrigin ||
					expectation.provisionId !== p.envelope.context.provisionId ||
					expectation.envelopeHash !==
						rootTransportProvisionEnvelopeHash(p.envelope) ||
					p.grant.envelopeHash !== expectation.envelopeHash ||
					p.grant.recipientEvidenceHash !==
						rootRecipientEvidenceHash(p.evidence)
				) {
					return unknown();
				}
			}
			const remaining = () =>
				Math.min(
					expiresAt - Date.now(),
					expiresAt - window.wall - (performance.now() - window.mono),
				);
			const check = () => {
				if (
					closed ||
					!Number.isSafeInteger(Date.now()) ||
					Date.now() < window.wall ||
					!Number.isFinite(performance.now()) ||
					performance.now() < window.mono ||
					remaining() < 1
				) {
					return unknown();
				}
				return Math.floor(remaining());
			};
			check();
			if (this.runtime.name !== "boat") {
				return unknown();
			}
			check();
			const bytes = executionSignedBytes(request);
			if (bytes.length > EXECUTION_GUEST_RPC_REQUEST_BYTES) {
				return unknown();
			}
			const stage = async () => {
				const handle = context.attempt.providerHandle!;
				const inspect = this.runtime.inspectState;
				check();
				if (
					(await Reflect.apply(inspect, this.runtime, [handle])) !== "running"
				) {
					return unknown();
				}
				check();
				const path = `/home/user/.ploy/env/${randomUUID()}.recipient.json`;
				const write = this.runtime.writeFile;
				check();
				await Reflect.apply(write, this.runtime, [
					handle,
					path,
					bytes.toString("utf8"),
				]);
				check();
				const execute = this.runtime.exec;
				check();
				const result = await Reflect.apply(execute, this.runtime, [
					handle,
					`/usr/bin/sudo -n /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin node /run/ploy/execution-controller/controller.mjs recipient-rpc ${shellQuote(path)} ${shellQuote(createHash("sha256").update(bytes).digest("hex"))}`,
					{ timeoutMs: check() },
				]);
				check();
				if (
					result.exitCode !== 0 ||
					result.truncated ||
					Buffer.byteLength(result.stdout) > EXECUTION_GUEST_RPC_RESPONSE_BYTES
				) {
					return unknown();
				}
				const raw = result.stdout,
					parsed = parseExecutionJson(raw);
				if (executionSignedBytes(parsed).toString("utf8") !== raw) {
					return unknown();
				}
				const reply = executionGuestRpcResponseSchema.parse(parsed);
				if (
					reply.operation !== request.operation ||
					reply.challenge !== request.challenge ||
					reply.issuedAt !== request.issuedAt ||
					reply.expiresAt !== request.expiresAt ||
					!same(reply.target, request.target)
				) {
					return unknown();
				}
				if (
					request.operation === "observe" &&
					reply.operation === "observe" &&
					(!same(reply.result.observation.target, request.target) ||
						reply.result.observation.challenge !==
							request.payload.recipientChallenge ||
						reply.result.observation.observedAt > Date.now() ||
						Date.now() - reply.result.observation.observedAt >= 30000)
				) {
					return unknown();
				}
				if (reply.operation !== "observe") {
					if (!expectation) {
						return unknown();
					}
					if (reply.result.state === "pending") {
						if (reply.result.provisionId !== expectation.provisionId) {
							return unknown();
						}
					} else if (
						!same(reply.result.receipt, { state: "committed", ...expectation })
					) {
						return unknown();
					}
				}
				check();
				return reply;
			};
			const expiry = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => {
						closed = true;
						reject(
							new ExecutionAuthorityError("EXECUTION_RECIPIENT_IO_UNKNOWN"),
						);
					},
					Math.max(0, remaining()),
				);
			});
			const reply = await Promise.race([stage(), expiry]);
			check();
			return reply;
		} catch {
			return unknown();
		} finally {
			closed = true;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}
	public async observe(
		allocation: ExecutionAllocationRecord,
		attempt: ExecutionAttemptRecord,
		recipientChallenge: string,
		originalWindow?: RecipientIoWindow,
	): Promise<RootRecipientObservation> {
		const reply = await this.call(
			allocation,
			attempt,
			"observe",
			{ recipientChallenge },
			undefined,
			originalWindow,
		);
		if (reply.operation !== "observe") {
			return unknown();
		}
		return reply.result.observation;
	}
	public async provision(
		allocation: ExecutionAllocationRecord,
		attempt: ExecutionAttemptRecord,
		payload: ProvisionPayload,
		ownedPins: OwnedRecipientReceiptPins,
		originalWindow?: RecipientIoWindow,
	): Promise<CommittedReceipt> {
		executionSignedBytes(ownedPins);
		const expected = expectedReceiptSchema.parse(ownedPins);
		const reply = await this.call(
			allocation,
			attempt,
			"provision",
			payload,
			expected,
			originalWindow,
		);
		if (reply.operation !== "provision") {
			return unknown();
		}
		return reply.result.receipt;
	}
	public async readCompleted(
		allocation: ExecutionAllocationRecord,
		attempt: ExecutionAttemptRecord,
		ownedPins: OwnedRecipientReceiptPins,
		originalWindow?: RecipientIoWindow,
	): Promise<CompletedRead> {
		executionSignedBytes(ownedPins);
		const expected = expectedReceiptSchema.parse(ownedPins);
		const reply = await this.call(
			allocation,
			attempt,
			"read-completed",
			{
				provisionId: expected.provisionId,
				envelopeHash: expected.envelopeHash,
			},
			expected,
			originalWindow,
		);
		if (reply.operation !== "read-completed") {
			return unknown();
		}
		return reply.result;
	}
}
