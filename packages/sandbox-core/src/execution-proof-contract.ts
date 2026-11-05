import { z } from "zod";

import {
	executionCanonicalHash,
	isCanonicalExecutionPublicKey,
} from "./execution-authority.js";

export const EXECUTION_PROOF_PATH = "/internal/authority/v2/proof";
export const EXECUTION_READY_PUBLICATION_PATH =
	"/internal/authority/v2/ready-publication";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const nonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const executionActorSubjectSchema = z
	.object({
		organizationId: id,
		projectId: id,
		trustedBackendOwnerId: id,
		backendPrincipalId: id,
		allocationIssuerId: id,
		allocationId: id,
		tenantId: id,
		taskOwnerId: id,
		repositoryAuthorizationId: id,
		taskId: id,
		conversationId: id,
		attemptId: id,
		epoch: revision,
		bootId: id,
	})
	.strict();

const reservationSubject = executionActorSubjectSchema
	.extend({
		reservationIntentHash: hash,
		parentContentHash: hash,
		parentContentRevision: revision,
		executionExpiresAt: time,
		contentHash: hash,
		applicationRuntimeSha256: hash,
		conversationId: id,
		reservationId: id,
	})
	.strict();

export const initialAdmissionSubjectSchema = reservationSubject
	.extend({
		originalAdmissionReceiptId: id,
		originalDeadlineReceiptId: id,
		originalFundingReceiptId: id,
	})
	.strict();
export const recoveryAdmissionSubjectSchema = reservationSubject
	.extend({
		committedRecoveryReceiptId: id,
		predecessorAttemptId: id,
		predecessorEpoch: revision,
		predecessorBootId: id,
		predecessorErasureReceiptId: id,
		backupBindingHash: hash,
		savedSessionIdHash: hash,
	})
	.strict();

export const assignedExecutionSubjectSchema = executionActorSubjectSchema
	.extend({
		assignedScopeHash: hash,
		physicalSandboxId: id,
		reservationIntentHash: hash,
		parentContentHash: hash,
		parentContentRevision: revision,
		executionExpiresAt: time,
		applicationRuntimeSha256: hash,
		controllerInstanceId: id,
		rootBootId: id,
		controllerRegistrationId: id,
	})
	.strict();

const evidenceHeader = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("platform-controller-evidence"),
		platformIssuerId: id,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		backendDeploymentId: id,
		purpose: z.literal("execution-recovery"),
		audience: z.string().max(256),
		observedAt: time,
		signature,
	})
	.strict();

/** Historical provenance only. It never proves the controller remains current/alive. */
export const controllerReadyEvidenceSchema = evidenceHeader
	.extend({
		kind: z.literal("controller-ready"),
		subject: assignedExecutionSubjectSchema,
		platformControllerSha256: hash,
		registrationRevision: revision,
		allocationReceiptId: id,
		providerObservationReceiptId: id,
		challengeHash: hash,
	})
	.strict()
	.refine(
		(value) =>
			value.audience ===
			`phantom:controller-evidence:${value.backendDeploymentId}:v2`,
		{ message: "Controller evidence audience mismatch" },
	);

export const controllerLoadEvidenceSchema = evidenceHeader
	.extend({
		kind: z.literal("controller-load"),
		subject: assignedExecutionSubjectSchema,
		controllerReadyEvidenceHash: hash,
		expectedStageReceiptId: id,
		applicationRuntimeSha256: hash,
		savedSessionIdHash: hash,
		runnerClaimHash: hash,
		orderedProducerAckHash: hash,
		durableRecoveryReceiptHash: hash,
		recoveryReadyAckHash: hash,
		controllerStateReceiptHash: hash,
		loadedSessionIdHash: hash,
		observedProducerSeq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
		observedAckedProducerSeq: z
			.number()
			.int()
			.min(1)
			.max(Number.MAX_SAFE_INTEGER),
		sourceAcceptedProducerSeq: z
			.number()
			.int()
			.min(1)
			.max(Number.MAX_SAFE_INTEGER),
		orderedFlushReceiptHash: hash,
	})
	.strict()
	.refine(
		(value) =>
			value.audience ===
			`phantom:controller-evidence:${value.backendDeploymentId}:v2`,
		{ message: "Controller evidence audience mismatch" },
	);

export const currentAuthorizationSubjectSchema = assignedExecutionSubjectSchema
	.extend({
		executionAction: z.enum([
			"bootstrap-pinned",
			"transfer-chunk",
			"restore",
			"install-current-auth",
			"start-restored",
		]),
		expectedStageReceiptId: id,
		credentialBindingHash: hash,
		credentialAuthorizationRevision: revision,
		controllerReadyEvidence: controllerReadyEvidenceSchema,
	})
	.strict();
export const loadReadySubjectSchema = assignedExecutionSubjectSchema
	.extend({
		expectedStageReceiptId: id,
		savedSessionIdHash: hash,
		readyPublicationReceiptId: id,
		controllerLoadEvidenceHash: hash,
		controllerReadyEvidence: controllerReadyEvidenceSchema,
	})
	.strict();

const requestHeader = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("platform-proof-request"),
		platformIssuerId: id,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		backendDeploymentId: id,
		purpose: z.literal("execution-recovery"),
		audience: z.string().max(256),
		nonce,
		issuedAt: time,
		expiresAt: time,
		requestHash: hash,
		signature,
	})
	.strict();

export const executionProofRequestSchema = z
	.discriminatedUnion("action", [
		requestHeader
			.extend({
				action: z.literal("initial-admission"),
				subject: initialAdmissionSubjectSchema,
			})
			.strict(),
		requestHeader
			.extend({
				action: z.literal("recovery-admission"),
				subject: recoveryAdmissionSubjectSchema,
			})
			.strict(),
		requestHeader
			.extend({
				action: z.literal("current-authorization"),
				subject: currentAuthorizationSubjectSchema,
			})
			.strict(),
		requestHeader
			.extend({
				action: z.literal("load-ready"),
				subject: loadReadySubjectSchema,
			})
			.strict(),
	])
	.refine(
		(value) =>
			value.audience === `phantom:authority:${value.backendDeploymentId}:v2`,
		{ message: "Proof audience mismatch" },
	)
	.refine(
		(value) =>
			value.expiresAt > value.issuedAt &&
			value.expiresAt - value.issuedAt <= 30000,
		{ message: "Proof request lifetime invalid" },
	);

export const executionReadyPublicationRequestSchema = requestHeader
	.extend({
		action: z.literal("publish-ready"),
		subject: assignedExecutionSubjectSchema
			.extend({
				publicationId: id,
				publicationContentHash: hash,
				controllerReadyEvidence: controllerReadyEvidenceSchema,
				controllerLoadEvidence: controllerLoadEvidenceSchema,
				savedSessionIdHash: hash,
				committedRecoveryReceiptId: id,
			})
			.strict(),
	})
	.strict()
	.refine(
		(value) =>
			value.audience === `phantom:authority:${value.backendDeploymentId}:v2`,
		{ message: "Ready publication audience mismatch" },
	)
	.refine(
		(value) =>
			value.expiresAt > value.issuedAt &&
			value.expiresAt - value.issuedAt <= 30000,
		{ message: "Ready publication lifetime invalid" },
	);

export const executionAuthorizationFactsSchema = z
	.object({
		ownerRevision: revision,
		repositoryAuthorizationRevision: revision,
		credentialAuthorizationRevision: revision,
		configurationPolicyRevision: revision,
		credentialBindingHash: hash,
		policyPublicationHash: hash,
		applicationRuntimeSha256: hash,
		current: z.literal(true),
	})
	.strict();

const admissionFacts = executionAuthorizationFactsSchema
	.extend({
		admissionReceiptId: id,
		reservationId: id,
		originalExecutionExpiresAt: time,
		parentContentHash: hash,
		parentContentRevision: revision,
	})
	.strict();
const initialFunding = z
	.object({
		kind: z.literal("initial"),
		heldSandbox: z.literal(true),
		heldTurn: z.boolean(),
		dailyTurnDebit: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
		sandboxReservationId: id,
		turnReservationId: id.nullable(),
		policyReceiptId: id,
	})
	.strict();
const recoveryFunding = z
	.object({
		kind: z.literal("recovery"),
		heldSandbox: z.literal(true),
		heldTurn: z.literal(false),
		dailyTurnDebit: z.literal(0),
		sandboxReservationId: id,
		turnReservationId: z.null(),
	})
	.strict();

const responseHeader = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("backend-proof-response"),
		issuerId: id,
		issuerRevision: revision,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		backendDeploymentId: id,
		purpose: z.literal("execution-recovery"),
		audience: z.string().max(256),
		nonce,
		requestHash: hash,
		subjectHash: hash,
		issuedAt: time,
		expiresAt: time,
		signature,
	})
	.strict();

export const executionProofResponseSchema = z
	.discriminatedUnion("action", [
		responseHeader
			.extend({
				action: z.literal("initial-admission"),
				subject: initialAdmissionSubjectSchema,
				proof: admissionFacts.extend({ funding: initialFunding }).strict(),
			})
			.strict(),
		responseHeader
			.extend({
				action: z.literal("recovery-admission"),
				subject: recoveryAdmissionSubjectSchema,
				proof: admissionFacts
					.extend({
						funding: recoveryFunding,
						committedRecoveryReceiptId: id,
						predecessorErasureReceiptId: id,
					})
					.strict(),
			})
			.strict(),
		responseHeader
			.extend({
				action: z.literal("current-authorization"),
				subject: currentAuthorizationSubjectSchema,
				proof: executionAuthorizationFactsSchema
					.extend({
						controllerReadyEvidenceHash: hash,
						expectedStageReceiptId: id,
					})
					.strict(),
			})
			.strict(),
		responseHeader
			.extend({
				action: z.literal("load-ready"),
				subject: loadReadySubjectSchema,
				proof: executionAuthorizationFactsSchema
					.extend({
						readyPublicationReceiptId: id,
						controllerReadyEvidenceHash: hash,
						controllerLoadEvidenceHash: hash,
						savedSessionIdHash: hash,
						runnerClaimHash: hash,
						orderedProducerAckHash: hash,
						durableRecoveryReceiptHash: hash,
						recoveryReadyAckHash: hash,
						readyAt: time,
					})
					.strict(),
			})
			.strict(),
	])
	.refine(
		(value) =>
			value.audience === `phantom:authority:${value.backendDeploymentId}:v2`,
		{ message: "Proof response audience mismatch" },
	)
	.refine(
		(value) =>
			value.expiresAt > value.issuedAt &&
			value.expiresAt - value.issuedAt <= 30000,
		{ message: "Proof response lifetime invalid" },
	);

/** Public metadata only. Callers must resolve these records from CURRENT trusted storage. */
export const executionAuthorityKeySchema = z
	.object({
		issuerId: id,
		issuerRevision: revision,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		role: z.enum([
			"platform-request",
			"controller-evidence",
			"operator-policy",
			"backend-response",
		]),
		publicKey: z
			.string()
			.min(40)
			.max(4096)
			.refine(isCanonicalExecutionPublicKey, {
				message: "Canonical Ed25519 SPKI PUBLIC KEY PEM required",
			}),
		backendDeploymentId: id,
		organizationId: id,
		projectId: id,
		delegationHash: hash,
		status: z.enum(["active", "revoked"]),
	})
	.strict();

export type ExecutionProofRequest = z.infer<typeof executionProofRequestSchema>;
export type ExecutionProofResponse = z.infer<
	typeof executionProofResponseSchema
>;
export type ExecutionReadyPublicationRequest = z.infer<
	typeof executionReadyPublicationRequestSchema
>;
export type ExecutionAuthorityKey = z.infer<typeof executionAuthorityKeySchema>;
export type ControllerReadyEvidence = z.infer<
	typeof controllerReadyEvidenceSchema
>;
export type ControllerLoadEvidence = z.infer<
	typeof controllerLoadEvidenceSchema
>;

export function executionProofRequestHash(
	request: ExecutionProofRequest | ExecutionReadyPublicationRequest,
): string {
	const { signature: _signature, requestHash: _requestHash, ...body } = request;
	return executionCanonicalHash("upstream-proof-request", body);
}
export function executionProofSubjectHash(
	request: ExecutionProofRequest | ExecutionReadyPublicationRequest,
): string {
	return executionCanonicalHash("proof-subject", request.subject);
}
export function executionReadyPublicationContentHash(request: {
	subject: ExecutionReadyPublicationRequest["subject"];
}): string {
	const {
		publicationId: _publicationId,
		publicationContentHash: _contentHash,
		...content
	} = request.subject;
	return executionCanonicalHash("ready-publication-content", content);
}

export const executionReadyPublicationResponseSchema = responseHeader
	.extend({
		action: z.literal("publish-ready"),
		publicationId: id,
		publicationContentHash: hash,
		readyPublicationReceiptId: id,
		controllerReadyEvidenceHash: hash,
		controllerLoadEvidenceHash: hash,
		savedSessionIdHash: hash,
		recoveryReadyAckHash: hash,
		readyEventSeq: revision,
		committedAt: time,
		disposition: z.enum(["new", "existing"]),
	})
	.strict()
	.refine(
		(value) =>
			value.audience === `phantom:authority:${value.backendDeploymentId}:v2`,
		{ message: "Ready receipt audience mismatch" },
	)
	.refine(
		(value) =>
			value.expiresAt > value.issuedAt &&
			value.expiresAt - value.issuedAt <= 30000,
		{ message: "Ready receipt lifetime invalid" },
	);
export type ExecutionReadyPublicationResponse = z.infer<
	typeof executionReadyPublicationResponseSchema
>;
