import { createPrivateKey, createPublicKey, sign } from "node:crypto";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import {
	assignedExecutionSubjectSchema,
	controllerReadyEvidenceSchema,
} from "./execution-proof-contract.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";

import type { ExecutionAuthorityKey } from "./execution-proof-contract.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
function canonicalBytes(size: number) {
	return z
		.string()
		.max(Math.ceil((size * 4) / 3))
		.refine((v) => {
			const b = Buffer.from(v, "base64url");
			return b.length === size && b.toString("base64url") === v;
		});
}
const processSchema = z
	.object({
		pid: z.number().int().min(1).max(4194304),
		startTicks: z.string().regex(/^[0-9]{1,64}$/),
	})
	.strict();
const subjectSchema = assignedExecutionSubjectSchema
	.extend({ controllerReadyEvidence: controllerReadyEvidenceSchema })
	.strict();
/** PURE metadata codec only. No observation, stored-row proof, Source ACK or execution authority. */
export const executionBootstrapStateRequestSchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("backend-bootstrap-state-request"),
		purpose: z.literal("execution-recovery"),
		audience: z.literal("ploy:execution-read:v1"),
		issuerId: id,
		issuerRevision: revision,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		backendDeploymentId: id,
		nonce: canonicalBytes(32),
		issuedAt: time,
		expiresAt: time,
		requestHash: hash,
		signature: canonicalBytes(64),
		subject: subjectSchema,
		contentHash: hash,
		bootstrapReceiptId: id,
		applicationBootstrapSha256: hash,
		applicationRuntimeSha256: hash,
		runnerClaimHash: hash,
		acceptedAt: time,
		savedSessionIdHash: hash,
	})
	.strict()
	.refine(
		(v) => {
			const { controllerReadyEvidence, ...assigned } = v.subject;
			return (
				v.issuedAt < v.expiresAt &&
				v.expiresAt - v.issuedAt <= 250 &&
				v.expiresAt <= v.subject.executionExpiresAt &&
				v.acceptedAt <= v.issuedAt &&
				v.issuerId === v.subject.allocationIssuerId &&
				v.backendDeploymentId === controllerReadyEvidence.backendDeploymentId &&
				v.applicationRuntimeSha256 === v.subject.applicationRuntimeSha256 &&
				controllerReadyEvidence.observedAt <= v.issuedAt &&
				equal(assigned, controllerReadyEvidence.subject)
			);
		},
		{ message: "Bootstrap read scope or original window mismatch" },
	);
export type ExecutionBootstrapStateRequest = z.infer<
	typeof executionBootstrapStateRequestSchema
>;
export const executionBootstrapCommittedStateSchema = z
	.object({
		state: z.literal("committed"),
		bootstrapReceiptId: id,
		controlRequestHash: hash,
		evidenceHash: hash,
		claimId: id,
		executionAssertionHash: hash,
		completedAt: time,
		applicationBootstrapSha256: hash,
		applicationRuntimeSha256: hash,
		runnerClaimHash: hash,
		acceptedAt: time,
		savedSessionIdHash: hash,
		rootProcess: processSchema,
		runtimeProcess: processSchema.extend({ uid: z.literal(10001) }).strict(),
		configSha256: hash,
	})
	.strict()
	.refine(
		(v) =>
			v.acceptedAt <= v.completedAt &&
			v.rootProcess.pid !== v.runtimeProcess.pid,
		{ message: "Bootstrap process or completion mismatch" },
	);
export type ExecutionBootstrapCommittedState = z.infer<
	typeof executionBootstrapCommittedStateSchema
>;
const registrationSchema = z
	.object({
		current: z.literal(true),
		controllerReadyEvidence: controllerReadyEvidenceSchema,
		controllerRegistrationId: id,
		registrationRevision: revision,
		issuerId: id,
		issuerRevision: revision,
		keyRevision: revision,
		revocationRevision: revision,
		rootBootId: id,
		controllerInstanceId: id,
		assignedScopeHash: hash,
	})
	.strict();
export const executionBootstrapStateReplySchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("platform-bootstrap-state"),
		purpose: z.literal("execution-recovery"),
		audience: z.string().min(1).max(256),
		platformIssuerId: id,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		backendDeploymentId: id,
		request: executionBootstrapStateRequestSchema,
		bootstrap: executionBootstrapCommittedStateSchema,
		registration: registrationSchema,
		allocationCasRevision: revision,
		attemptCasRevision: revision,
		observedAt: time,
		expiresAt: time,
		metadataOnly: z.literal(true),
		runtimeAvailable: z.literal(false),
		signature: canonicalBytes(64),
	})
	.strict()
	.refine(
		(v) => {
			const q = v.request,
				b = v.bootstrap,
				r = v.registration,
				s = q.subject;
			return (
				v.audience === `backend-execution:${v.backendDeploymentId}:v2` &&
				v.backendDeploymentId === q.backendDeploymentId &&
				q.issuedAt <= v.observedAt &&
				v.observedAt < v.expiresAt &&
				v.expiresAt <= q.expiresAt &&
				b.acceptedAt <= b.completedAt &&
				b.completedAt <= v.observedAt &&
				b.bootstrapReceiptId === q.bootstrapReceiptId &&
				b.controlRequestHash !== q.requestHash &&
				b.applicationBootstrapSha256 === q.applicationBootstrapSha256 &&
				b.applicationRuntimeSha256 === q.applicationRuntimeSha256 &&
				b.runnerClaimHash === q.runnerClaimHash &&
				b.acceptedAt === q.acceptedAt &&
				b.savedSessionIdHash === q.savedSessionIdHash &&
				equal(r.controllerReadyEvidence, s.controllerReadyEvidence) &&
				r.controllerRegistrationId === s.controllerRegistrationId &&
				r.registrationRevision ===
					s.controllerReadyEvidence.registrationRevision &&
				r.issuerId === q.issuerId &&
				r.issuerRevision === q.issuerRevision &&
				r.keyRevision === q.keyRevision &&
				r.revocationRevision === q.issuerRevision &&
				r.rootBootId === s.rootBootId &&
				r.controllerInstanceId === s.controllerInstanceId &&
				r.assignedScopeHash === s.assignedScopeHash
			);
		},
		{ message: "Bootstrap read stage, enrollment or window mismatch" },
	);
export type ExecutionBootstrapStateReply = z.infer<
	typeof executionBootstrapStateReplySchema
>;
function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_BOOTSTRAP_STATE_INVALID");
}
function equal(a: unknown, b: unknown) {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
function object(raw: unknown): Record<string, unknown> {
	if (typeof raw === "string" && Buffer.byteLength(raw) > 65536) {
		return invalid();
	}
	const v = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	if (
		executionSignedBytes(v).length > 65536 ||
		!v ||
		typeof v !== "object" ||
		Array.isArray(v)
	) {
		return invalid();
	}
	return v as Record<string, unknown>;
}
function unsigned<T extends { signature: string }>(v: T) {
	const { signature: _signature, ...body } = v;
	return body;
}
function signature(v: unknown, privateKey: string) {
	if (typeof privateKey !== "string" || privateKey.length > 4096) {
		return invalid();
	}
	const key = createPrivateKey(privateKey);
	if (key.asymmetricKeyType !== "ed25519") {
		return invalid();
	}
	return sign(null, executionSignedBytes(v), key).toString("base64url");
}
function currentTrust(raw: ExecutionRegistrationPublicTrust) {
	const trust = executionRegistrationPublicTrustSchema.parse(object(raw));
	const identities = new Set<string>(),
		active = new Set<string>(),
		roles = new Map<string, string>();
	for (const k of trust.keys) {
		const identity = JSON.stringify([
			k.issuerId,
			k.keyId,
			k.keyRevision,
			k.registryRevision,
		]);
		const current = JSON.stringify([k.issuerId, k.keyId]);
		const fingerprint = createPublicKey(k.publicKey)
			.export({ type: "spki", format: "der" })
			.toString("base64");
		if (
			identities.has(identity) ||
			(k.status === "active" && active.has(current)) ||
			(roles.has(fingerprint) && roles.get(fingerprint) !== k.role)
		) {
			return invalid();
		}
		identities.add(identity);
		if (k.status === "active") {
			active.add(current);
		}
		roles.set(fingerprint, k.role);
	}
	return trust;
}
function roleKey(
	trust: ExecutionRegistrationPublicTrust,
	role: ExecutionAuthorityKey["role"],
	issuerId: string,
	keyId: string,
	keyRevision: number,
	registryRevision: number,
) {
	const matches = trust.keys.filter(
		(k) =>
			k.status === "active" &&
			k.role === role &&
			k.issuerId === issuerId &&
			k.keyId === keyId &&
			k.keyRevision === keyRevision &&
			k.registryRevision === registryRevision &&
			k.backendDeploymentId === trust.backendDeploymentId &&
			k.organizationId === trust.organizationId &&
			k.projectId === trust.projectId &&
			k.delegationHash === trust.delegationHash,
	);
	if (matches.length !== 1) {
		return invalid();
	}
	return matches[0];
}
export function executionBootstrapStateRequestHash(raw: unknown): string {
	const value = object(raw);
	const { signature: _signature, requestHash: _requestHash, ...body } = value;
	return executionCanonicalHash("execution-bootstrap-state-request", body);
}
export function signExecutionBootstrapStateRequest(
	raw: unknown,
	privateKey: string,
): ExecutionBootstrapStateRequest {
	try {
		const input = object(raw);
		if ("signature" in input || "requestHash" in input) {
			return invalid();
		}
		const value = executionBootstrapStateRequestSchema.parse({
			...input,
			requestHash: "0".repeat(64),
			signature: "A".repeat(86),
		});
		value.requestHash = executionBootstrapStateRequestHash(value);
		value.signature = signature(unsigned(value), privateKey);
		return executionBootstrapStateRequestSchema.parse(value);
	} catch {
		return invalid();
	}
}
export function verifyExecutionBootstrapStateRequest(
	raw: unknown,
	rawTrust: ExecutionRegistrationPublicTrust,
	now: number,
): ExecutionBootstrapStateRequest {
	try {
		const value = executionBootstrapStateRequestSchema.parse(object(raw)),
			trust = currentTrust(rawTrust),
			s = value.subject;
		const key = roleKey(
			trust,
			"backend-response",
			value.issuerId,
			value.keyId,
			value.keyRevision,
			value.registryRevision,
		);
		const ready = s.controllerReadyEvidence;
		const readyKey = roleKey(
			trust,
			"controller-evidence",
			ready.platformIssuerId,
			ready.keyId,
			ready.keyRevision,
			ready.registryRevision,
		);
		if (
			!Number.isSafeInteger(now) ||
			now < value.issuedAt ||
			now >= value.expiresAt ||
			value.issuerId !== trust.allocationIssuerId ||
			value.issuerRevision !== key.issuerRevision ||
			value.backendDeploymentId !== trust.backendDeploymentId ||
			s.organizationId !== trust.organizationId ||
			s.projectId !== trust.projectId ||
			s.trustedBackendOwnerId !== trust.trustedBackendOwnerId ||
			s.backendPrincipalId !== trust.backendPrincipalId ||
			executionBootstrapStateRequestHash(value) !== value.requestHash ||
			!verifyExecutionSignature(
				unsigned(value),
				value.signature,
				key.publicKey,
			) ||
			!verifyExecutionSignature(
				unsigned(ready),
				ready.signature,
				readyKey.publicKey,
			)
		) {
			return invalid();
		}
		return value;
	} catch {
		return invalid();
	}
}
export function signExecutionBootstrapStateReply(
	raw: unknown,
	privateKey: string,
): ExecutionBootstrapStateReply {
	try {
		const input = object(raw);
		if ("signature" in input) {
			return invalid();
		}
		const value = executionBootstrapStateReplySchema.parse({
			...input,
			signature: "A".repeat(86),
		});
		value.signature = signature(unsigned(value), privateKey);
		return executionBootstrapStateReplySchema.parse(value);
	} catch {
		return invalid();
	}
}
/** expected is an independently trusted ORIGINAL committed-stage projection, never derived from the received reply. This primitive cannot prove its producer or Source's current lease/rows. */
export function verifyExecutionBootstrapStateReply(
	raw: unknown,
	request: ExecutionBootstrapStateRequest,
	rawTrust: ExecutionRegistrationPublicTrust,
	expected: ExecutionBootstrapCommittedState,
	now: number,
): ExecutionBootstrapStateReply {
	try {
		const trust = currentTrust(rawTrust);
		verifyExecutionBootstrapStateRequest(request, trust, now);
		const value = executionBootstrapStateReplySchema.parse(object(raw));
		const key = roleKey(
			trust,
			"controller-evidence",
			value.platformIssuerId,
			value.keyId,
			value.keyRevision,
			value.registryRevision,
		);
		if (
			value.backendDeploymentId !== trust.backendDeploymentId ||
			!equal(value.request, request) ||
			!equal(
				value.bootstrap,
				executionBootstrapCommittedStateSchema.parse(object(expected)),
			) ||
			value.observedAt > now ||
			now >= value.expiresAt ||
			!verifyExecutionSignature(unsigned(value), value.signature, key.publicKey)
		) {
			return invalid();
		}
		return value;
	} catch {
		return invalid();
	}
}
