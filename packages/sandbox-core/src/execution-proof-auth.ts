import {
	createHash,
	createPrivateKey,
	createPublicKey,
	sign,
} from "node:crypto";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import {
	assignedExecutionSubjectSchema,
	controllerLoadEvidenceSchema,
	controllerReadyEvidenceSchema,
	executionAuthorityKeySchema,
	executionProofRequestHash,
	executionProofRequestSchema,
	executionProofResponseSchema,
	executionProofSubjectHash,
	executionReadyPublicationRequestSchema,
	executionReadyPublicationContentHash,
	executionReadyPublicationResponseSchema,
} from "./execution-proof-contract.js";

import type {
	ControllerLoadEvidence,
	ControllerReadyEvidence,
	ExecutionAuthorityKey,
	ExecutionProofRequest,
	ExecutionProofResponse,
	ExecutionReadyPublicationRequest,
	ExecutionReadyPublicationResponse,
} from "./execution-proof-contract.js";
import type { ZodType } from "zod";

/** Resolve from CURRENT private committed storage, NEVER from an HTTP body/worker env. */
export interface ExecutionProofVerificationContext {
	backendDeploymentId: string;
	organizationId: string;
	projectId: string;
	trustedBackendOwnerId: string;
	backendPrincipalId: string;
	allocationIssuerId: string;
	delegationHash: string;
	keys: readonly ExecutionAuthorityKey[];
}

function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_PROOF_INVALID");
}
function safeValue(raw: unknown): unknown {
	const value = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	executionSignedBytes(value);
	return value;
}
function record(raw: unknown): Record<string, unknown> {
	const value = safeValue(raw);
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return invalid();
	}
	return value as Record<string, unknown>;
}
function parse<T>(schema: ZodType<T>, raw: unknown): T {
	try {
		return schema.parse(safeValue(raw));
	} catch {
		return invalid();
	}
}
function unsigned<T extends { signature: string }>(
	value: T,
): Omit<T, "signature"> {
	const { signature: _signature, ...body } = value;
	return body;
}
function signValue(value: unknown, privateKey: string): string {
	try {
		if (privateKey.length > 4096) {
			return invalid();
		}
		const key = createPrivateKey(privateKey);
		if (key.asymmetricKeyType !== "ed25519") {
			return invalid();
		}
		return sign(null, executionSignedBytes(value), key).toString("base64url");
	} catch {
		return invalid();
	}
}
function signEnvelope<T extends { signature: string }>(
	schema: ZodType<T>,
	raw: unknown,
	privateKey: string,
): T {
	const input = record(raw);
	if ("signature" in input) {
		return invalid();
	}
	const draft = parse(schema, { ...input, signature: "A".repeat(86) });
	return parse(schema, {
		...draft,
		signature: signValue(unsigned(draft), privateKey),
	});
}

export function signExecutionProofRequest(
	raw: unknown,
	privateKey: string,
): ExecutionProofRequest {
	const input = record(raw);
	if ("signature" in input || "requestHash" in input) {
		return invalid();
	}
	const draft = parse(executionProofRequestSchema, {
		...input,
		requestHash: "0".repeat(64),
		signature: "A".repeat(86),
	});
	draft.requestHash = executionProofRequestHash(draft);
	return parse(executionProofRequestSchema, {
		...draft,
		signature: signValue(unsigned(draft), privateKey),
	});
}
export function signExecutionReadyPublication(
	raw: unknown,
	privateKey: string,
): ExecutionReadyPublicationRequest {
	const input = record(raw);
	if ("signature" in input || "requestHash" in input) {
		return invalid();
	}
	const draft = parse(executionReadyPublicationRequestSchema, {
		...input,
		requestHash: "0".repeat(64),
		signature: "A".repeat(86),
	});
	draft.requestHash = executionProofRequestHash(draft);
	return parse(executionReadyPublicationRequestSchema, {
		...draft,
		signature: signValue(unsigned(draft), privateKey),
	});
}
export function signControllerReadyEvidence(
	raw: unknown,
	privateKey: string,
): ControllerReadyEvidence {
	return signEnvelope(controllerReadyEvidenceSchema, raw, privateKey);
}
export function signControllerLoadEvidence(
	raw: unknown,
	privateKey: string,
): ControllerLoadEvidence {
	return signEnvelope(controllerLoadEvidenceSchema, raw, privateKey);
}
export function signExecutionProofResponse(
	raw: unknown,
	privateKey: string,
): ExecutionProofResponse {
	const result = signEnvelope(executionProofResponseSchema, raw, privateKey);
	if (
		result.subjectHash !==
		executionCanonicalHash("proof-subject", result.subject)
	) {
		return invalid();
	}
	return result;
}

function keyFingerprint(key: string): string {
	try {
		const parsed = createPublicKey(key);
		if (parsed.asymmetricKeyType !== "ed25519") {
			return invalid();
		}
		return createHash("sha256")
			.update(parsed.export({ type: "spki", format: "der" }))
			.digest("hex");
	} catch {
		return invalid();
	}
}
function currentKeys(
	context: ExecutionProofVerificationContext,
): ExecutionAuthorityKey[] {
	if (context.keys.length < 1 || context.keys.length > 64) {
		return invalid();
	}
	const keys = context.keys.map((key) =>
		parse(executionAuthorityKeySchema, key),
	);
	const identities = new Set<string>();
	const active = new Set<string>();
	const roles = new Map<string, string>();
	for (const key of keys) {
		const identity = JSON.stringify([
			key.issuerId,
			key.keyId,
			key.keyRevision,
			key.registryRevision,
		]);
		if (identities.has(identity)) {
			return invalid();
		}
		identities.add(identity);
		const current = JSON.stringify([key.issuerId, key.keyId]);
		if (key.status === "active") {
			if (active.has(current)) {
				return invalid();
			}
			active.add(current);
		}
		const fingerprint = keyFingerprint(key.publicKey);
		if (roles.has(fingerprint) && roles.get(fingerprint) !== key.role) {
			return invalid();
		}
		roles.set(fingerprint, key.role);
	}
	return keys;
}
function roleKey(
	context: ExecutionProofVerificationContext,
	role: ExecutionAuthorityKey["role"],
	identity: {
		issuerId: string;
		keyId: string;
		keyRevision: number;
		registryRevision: number;
	},
): ExecutionAuthorityKey {
	const keys = currentKeys(context);
	const matches = keys.filter(
		(key) =>
			key.status === "active" &&
			key.role === role &&
			key.issuerId === identity.issuerId &&
			key.keyId === identity.keyId &&
			key.keyRevision === identity.keyRevision &&
			key.registryRevision === identity.registryRevision &&
			key.backendDeploymentId === context.backendDeploymentId &&
			key.organizationId === context.organizationId &&
			key.projectId === context.projectId &&
			key.delegationHash === context.delegationHash,
	);
	if (matches.length !== 1) {
		return invalid();
	}
	return matches[0];
}
function assertActor(
	subject: {
		organizationId: string;
		projectId: string;
		trustedBackendOwnerId: string;
		backendPrincipalId: string;
		allocationIssuerId: string;
	},
	context: ExecutionProofVerificationContext,
): void {
	if (
		subject.organizationId !== context.organizationId ||
		subject.projectId !== context.projectId ||
		subject.trustedBackendOwnerId !== context.trustedBackendOwnerId ||
		subject.backendPrincipalId !== context.backendPrincipalId ||
		subject.allocationIssuerId !== context.allocationIssuerId
	) {
		invalid();
	}
}
function assertWindow(
	value: { issuedAt: number; expiresAt: number },
	now: number,
): void {
	if (
		!Number.isSafeInteger(now) ||
		now < value.issuedAt ||
		now >= value.expiresAt
	) {
		invalid();
	}
}
function assignedHash(subject: unknown): string {
	// Projection only AFTER the outer strict schema has rejected unknown input fields.
	return executionCanonicalHash(
		"assigned-proof-subject",
		assignedExecutionSubjectSchema.strip().parse(subject),
	);
}
function verifyEvidence(
	value: ControllerReadyEvidence | ControllerLoadEvidence,
	expected: unknown,
	context: ExecutionProofVerificationContext,
	now: number,
): void {
	assertActor(value.subject, context);
	const key = roleKey(context, "controller-evidence", {
		...value,
		issuerId: value.platformIssuerId,
	});
	if (
		value.backendDeploymentId !== context.backendDeploymentId ||
		value.observedAt > now ||
		value.observedAt >= value.subject.executionExpiresAt ||
		assignedHash(value.subject) !== assignedHash(expected) ||
		!verifyExecutionSignature(unsigned(value), value.signature, key.publicKey)
	) {
		invalid();
	}
}

/** Authenticates provenance/current keys only; the source must still read authoritative facts. */
export function verifyPlatformExecutionProofRequest(
	raw: unknown,
	context: ExecutionProofVerificationContext,
	now: number,
): ExecutionProofRequest {
	const request = parse(executionProofRequestSchema, raw);
	assertActor(request.subject, context);
	assertWindow(request, now);
	const key = roleKey(context, "platform-request", {
		...request,
		issuerId: request.platformIssuerId,
	});
	if (
		request.backendDeploymentId !== context.backendDeploymentId ||
		request.requestHash !== executionProofRequestHash(request) ||
		!verifyExecutionSignature(
			unsigned(request),
			request.signature,
			key.publicKey,
		)
	) {
		return invalid();
	}
	if (
		request.action !== "load-ready" &&
		(now >= request.subject.executionExpiresAt ||
			request.expiresAt > request.subject.executionExpiresAt)
	) {
		return invalid();
	}
	if (request.action === "initial-admission" && request.subject.epoch !== 1) {
		return invalid();
	}
	if (
		request.action === "recovery-admission" &&
		(request.subject.epoch !== request.subject.predecessorEpoch + 1 ||
			request.subject.attemptId === request.subject.predecessorAttemptId ||
			request.subject.bootId === request.subject.predecessorBootId)
	) {
		return invalid();
	}
	if (
		request.action === "current-authorization" ||
		request.action === "load-ready"
	) {
		verifyEvidence(
			request.subject.controllerReadyEvidence,
			request.subject,
			context,
			now,
		);
	}
	return request;
}

/** Does not publish readiness: actual durable runner/ACP ACK join belongs to the source CAS. */
export function verifyExecutionReadyPublication(
	raw: unknown,
	context: ExecutionProofVerificationContext,
	now: number,
): ExecutionReadyPublicationRequest {
	const request = parse(executionReadyPublicationRequestSchema, raw);
	assertActor(request.subject, context);
	assertWindow(request, now);
	const key = roleKey(context, "platform-request", {
		...request,
		issuerId: request.platformIssuerId,
	});
	if (
		request.backendDeploymentId !== context.backendDeploymentId ||
		request.requestHash !== executionProofRequestHash(request) ||
		now >= request.subject.executionExpiresAt ||
		request.expiresAt > request.subject.executionExpiresAt ||
		!verifyExecutionSignature(
			unsigned(request),
			request.signature,
			key.publicKey,
		)
	) {
		return invalid();
	}
	if (
		request.subject.publicationContentHash !==
		executionReadyPublicationContentHash(request)
	) {
		return invalid();
	}
	const ready = request.subject.controllerReadyEvidence;
	const load = request.subject.controllerLoadEvidence;
	verifyEvidence(ready, request.subject, context, now);
	verifyEvidence(load, request.subject, context, now);
	if (
		load.controllerReadyEvidenceHash !==
			executionCanonicalHash("controller-ready-evidence", ready) ||
		load.savedSessionIdHash !== request.subject.savedSessionIdHash ||
		load.loadedSessionIdHash !== request.subject.savedSessionIdHash ||
		load.applicationRuntimeSha256 !==
			request.subject.applicationRuntimeSha256 ||
		load.observedProducerSeq < 1 ||
		load.observedProducerSeq !== load.observedAckedProducerSeq ||
		load.observedProducerSeq !== load.sourceAcceptedProducerSeq
	) {
		return invalid();
	}
	return request;
}

export function verifyExecutionProofResponse(
	raw: unknown,
	request: ExecutionProofRequest,
	context: ExecutionProofVerificationContext,
	now: number,
): ExecutionProofResponse {
	request = parse(executionProofRequestSchema, request);
	if (request.requestHash !== executionProofRequestHash(request)) {
		return invalid();
	}
	const response = parse(executionProofResponseSchema, raw);
	assertActor(response.subject, context);
	assertWindow(response, now);
	const key = roleKey(context, "backend-response", response);
	if (
		response.issuerRevision !== key.issuerRevision ||
		response.backendDeploymentId !== context.backendDeploymentId ||
		response.action !== request.action ||
		response.audience !== request.audience ||
		response.nonce !== request.nonce ||
		response.requestHash !== request.requestHash ||
		response.subjectHash !== executionProofSubjectHash(request) ||
		executionCanonicalHash("proof-subject", response.subject) !==
			executionProofSubjectHash(request) ||
		response.expiresAt > request.expiresAt ||
		response.issuedAt < request.issuedAt ||
		!verifyExecutionSignature(
			unsigned(response),
			response.signature,
			key.publicKey,
		)
	) {
		return invalid();
	}
	if (
		(response.action === "initial-admission" &&
			request.action === "initial-admission") ||
		(response.action === "recovery-admission" &&
			request.action === "recovery-admission")
	) {
		if (
			response.proof.originalExecutionExpiresAt !==
				request.subject.executionExpiresAt ||
			response.proof.parentContentHash !== request.subject.parentContentHash ||
			response.proof.parentContentRevision !==
				request.subject.parentContentRevision ||
			response.proof.reservationId !== request.subject.reservationId ||
			response.proof.funding.sandboxReservationId !==
				request.subject.reservationId ||
			response.proof.applicationRuntimeSha256 !==
				request.subject.applicationRuntimeSha256
		) {
			return invalid();
		}
	}
	if (
		response.action === "initial-admission" &&
		request.action === "initial-admission" &&
		(response.proof.admissionReceiptId !==
			request.subject.originalAdmissionReceiptId ||
			response.proof.funding.policyReceiptId !==
				request.subject.originalFundingReceiptId)
	) {
		return invalid();
	}
	if (
		response.action === "recovery-admission" &&
		request.action === "recovery-admission" &&
		(response.proof.committedRecoveryReceiptId !==
			request.subject.committedRecoveryReceiptId ||
			response.proof.admissionReceiptId !==
				request.subject.committedRecoveryReceiptId ||
			response.proof.predecessorErasureReceiptId !==
				request.subject.predecessorErasureReceiptId)
	) {
		return invalid();
	}
	if (
		response.action === "current-authorization" &&
		request.action === "current-authorization" &&
		(response.proof.controllerReadyEvidenceHash !==
			executionCanonicalHash(
				"controller-ready-evidence",
				request.subject.controllerReadyEvidence,
			) ||
			response.proof.expectedStageReceiptId !==
				request.subject.expectedStageReceiptId ||
			response.proof.credentialBindingHash !==
				request.subject.credentialBindingHash ||
			response.proof.credentialAuthorizationRevision !==
				request.subject.credentialAuthorizationRevision ||
			response.proof.applicationRuntimeSha256 !==
				request.subject.applicationRuntimeSha256)
	) {
		return invalid();
	}
	if (
		response.action === "load-ready" &&
		request.action === "load-ready" &&
		(response.proof.readyPublicationReceiptId !==
			request.subject.readyPublicationReceiptId ||
			response.proof.savedSessionIdHash !==
				request.subject.savedSessionIdHash ||
			response.proof.controllerLoadEvidenceHash !==
				request.subject.controllerLoadEvidenceHash ||
			response.proof.controllerReadyEvidenceHash !==
				executionCanonicalHash(
					"controller-ready-evidence",
					request.subject.controllerReadyEvidence,
				) ||
			response.proof.applicationRuntimeSha256 !==
				request.subject.applicationRuntimeSha256)
	) {
		return invalid();
	}
	return response;
}
export function signExecutionReadyPublicationResponse(
	raw: unknown,
	privateKey: string,
): ExecutionReadyPublicationResponse {
	return signEnvelope(executionReadyPublicationResponseSchema, raw, privateKey);
}
export function verifyExecutionReadyPublicationResponse(
	raw: unknown,
	request: ExecutionReadyPublicationRequest,
	context: ExecutionProofVerificationContext,
	now: number,
): ExecutionReadyPublicationResponse {
	request = parse(executionReadyPublicationRequestSchema, request);
	const response = parse(executionReadyPublicationResponseSchema, raw);
	assertActor(request.subject, context);
	assertWindow(response, now);
	const key = roleKey(context, "backend-response", response);
	if (
		request.requestHash !== executionProofRequestHash(request) ||
		request.subject.publicationContentHash !==
			executionReadyPublicationContentHash(request) ||
		response.issuerRevision !== key.issuerRevision ||
		response.backendDeploymentId !== context.backendDeploymentId ||
		response.audience !== request.audience ||
		response.nonce !== request.nonce ||
		response.requestHash !== request.requestHash ||
		response.subjectHash !== executionProofSubjectHash(request) ||
		response.expiresAt > request.expiresAt ||
		response.issuedAt < request.issuedAt ||
		response.committedAt > now ||
		response.publicationId !== request.subject.publicationId ||
		response.readyPublicationReceiptId !== request.subject.publicationId ||
		response.publicationContentHash !==
			request.subject.publicationContentHash ||
		response.controllerReadyEvidenceHash !==
			executionCanonicalHash(
				"controller-ready-evidence",
				request.subject.controllerReadyEvidence,
			) ||
		response.controllerLoadEvidenceHash !==
			executionCanonicalHash(
				"controller-load-evidence",
				request.subject.controllerLoadEvidence,
			) ||
		response.savedSessionIdHash !== request.subject.savedSessionIdHash ||
		response.recoveryReadyAckHash !==
			request.subject.controllerLoadEvidence.recoveryReadyAckHash ||
		!verifyExecutionSignature(
			unsigned(response),
			response.signature,
			key.publicKey,
		)
	) {
		return invalid();
	}
	return response;
}
