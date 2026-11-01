import { generateKeyPairSync, createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

import {
	executionCanonicalHash,
	executionProofSubjectHash,
	executionReadyPublicationContentHash,
	executionSavedSessionIdHash,
	executionRunnerClaimHash,
	executionOrderedProducerAckHash,
	executionRecoveryReceiptHash,
	executionRecoveryReadyAckHash,
	executionRawReadyAckSchema,
	signExecutionProofRequest,
	signControllerReadyEvidence,
	signControllerLoadEvidence,
	signExecutionReadyPublication,
	signExecutionProofResponse,
	signExecutionReadyPublicationResponse,
	verifyPlatformExecutionProofRequest,
	verifyExecutionReadyPublication,
	verifyExecutionProofResponse,
	verifyExecutionReadyPublicationResponse,
} from "../packages/sandbox-core/src/index.js";

const h = (value: string) =>
	createHash("sha256")
		.update(`PUBLIC-SYNTHETIC-FIXTURE:${value}`)
		.digest("hex");
const roles = [
	"platform-request",
	"controller-evidence",
	"operator-policy",
	"backend-response",
] as const;
const signers = roles.map((role) => {
	const pair = generateKeyPairSync("ed25519");
	return {
		privateKey: pair.privateKey
			.export({ type: "pkcs8", format: "pem" })
			.toString(),
		key: {
			issuerId:
				role === "backend-response" ? "fixture-backend" : "fixture-platform",
			issuerRevision: 1,
			keyId: role,
			keyRevision: 1,
			registryRevision: 1,
			role,
			publicKey: pair.publicKey
				.export({ type: "spki", format: "pem" })
				.toString(),
			backendDeploymentId: "fixture-deployment",
			organizationId: "fixture-org",
			projectId: "fixture-project",
			delegationHash: h("delegation"),
			status: "active" as const,
		},
	};
});
const requestKey = signers[0]!.privateKey;
const evidenceKey = signers[1]!.privateKey;
const backendKey = signers[3]!.privateKey;
const context = {
	backendDeploymentId: "fixture-deployment",
	organizationId: "fixture-org",
	projectId: "fixture-project",
	trustedBackendOwnerId: "fixture-operator",
	backendPrincipalId: "fixture-backend-service",
	allocationIssuerId: "fixture-backend",
	delegationHash: h("delegation"),
	keys: signers.map((signer) => signer.key),
};
const actor = {
	organizationId: context.organizationId,
	projectId: context.projectId,
	trustedBackendOwnerId: context.trustedBackendOwnerId,
	backendPrincipalId: context.backendPrincipalId,
	allocationIssuerId: context.allocationIssuerId,
	allocationId: "fixture-allocation",
	tenantId: "fixture-tenant",
	taskOwnerId: "fixture-resource-owner",
	repositoryAuthorizationId: "fixture-repository",
	taskId: "fixture-task",
	conversationId: "fixture-conversation",
	attemptId: "fixture-new-attempt",
	epoch: 2,
	bootId: "fixture-new-boot",
};
const reservation = {
	...actor,
	reservationIntentHash: h("intent"),
	parentContentHash: h("parent"),
	parentContentRevision: 1,
	executionExpiresAt: 100000,
	contentHash: h("workspace"),
	applicationRuntimeSha256: h("application"),
	reservationId: "fixture-reservation",
};
const assigned = {
	...actor,
	assignedScopeHash: h("assigned"),
	physicalSandboxId: "fixture-physical",
	reservationIntentHash: h("intent"),
	parentContentHash: h("parent"),
	parentContentRevision: 1,
	executionExpiresAt: 100000,
	applicationRuntimeSha256: h("application"),
	controllerInstanceId: "fixture-controller",
	rootBootId: "fixture-root-boot",
	controllerRegistrationId: "fixture-registration",
};
const ackActor = {
	tenantId: actor.tenantId,
	taskId: actor.taskId,
	attemptId: actor.attemptId,
	epoch: actor.epoch,
	bootId: actor.bootId,
	conversationId: actor.conversationId,
	savedSessionIdHash: executionSavedSessionIdHash(
		"synthetic-saved-acp-session",
	),
};
const runnerClaim = {
	actor: ackActor,
	claimReceiptId: "fixture-first-claim",
	executionExpiresAt: 100000,
	acceptedAt: 800,
};
const orderedProducerAck = {
	actor: ackActor,
	producerSeq: 4,
	lastAcceptedEventDigest: h("opaque-legacy-event-digest"),
};
const durableRecoveryReceipt = {
	actor: ackActor,
	requestId: "fixture-resume",
	storedLegacyRequestHash: h("opaque-legacy-request-digest"),
	generation: "fixture-generation",
	reservationId: reservation.reservationId,
	backupBindingHash: h("backup"),
	predecessor: {
		attemptId: "fixture-old-attempt",
		epoch: 1,
		bootId: "fixture-old-boot",
		erasureReceiptId: "fixture-erasure",
	},
	originalExecutionExpiresAt: 100000,
};
const firstDigests = {
	savedSessionIdHash: ackActor.savedSessionIdHash,
	runnerClaimHash: executionRunnerClaimHash(runnerClaim),
	orderedProducerAckHash: executionOrderedProducerAckHash(orderedProducerAck),
	durableRecoveryReceiptHash: executionRecoveryReceiptHash(
		durableRecoveryReceipt,
	),
};
const recoveryReadyAck = {
	actor: ackActor,
	readyAckReceiptId: "fixture-first-raw-ack",
	runnerClaimHash: firstDigests.runnerClaimHash,
	orderedProducerAckHash: firstDigests.orderedProducerAckHash,
	durableRecoveryReceiptHash: firstDigests.durableRecoveryReceiptHash,
	loadedSessionIdHash: ackActor.savedSessionIdHash,
	rawAckAt: 1000,
};
const rawAck = executionRawReadyAckSchema.parse({
	version: 2,
	authorityClass: "runner-ready-ack",
	status: "pending-publication",
	runnerClaim,
	orderedProducerAck,
	durableRecoveryReceipt,
	recoveryReadyAck,
	digests: {
		...firstDigests,
		recoveryReadyAckHash: executionRecoveryReadyAckHash(recoveryReadyAck),
	},
});
const evidenceHeader = {
	version: 2,
	authorityClass: "platform-controller-evidence",
	platformIssuerId: "fixture-platform",
	keyId: "controller-evidence",
	keyRevision: 1,
	registryRevision: 1,
	backendDeploymentId: context.backendDeploymentId,
	purpose: "execution-recovery",
	audience: "phantom:controller-evidence:fixture-deployment:v2",
};
const ready = signControllerReadyEvidence(
	{
		...evidenceHeader,
		observedAt: 500,
		kind: "controller-ready",
		subject: assigned,
		platformControllerSha256: h("minimal-controller"),
		registrationRevision: 1,
		allocationReceiptId: "fixture-allocation-receipt",
		providerObservationReceiptId: "fixture-provider-observation",
		challengeHash: h("challenge"),
	},
	evidenceKey,
);
const load = signControllerLoadEvidence(
	{
		...evidenceHeader,
		observedAt: 1100,
		kind: "controller-load",
		subject: assigned,
		controllerReadyEvidenceHash: executionCanonicalHash(
			"controller-ready-evidence",
			ready,
		),
		expectedStageReceiptId: "fixture-auth-installed",
		applicationRuntimeSha256: assigned.applicationRuntimeSha256,
		savedSessionIdHash: ackActor.savedSessionIdHash,
		...rawAck.digests,
		controllerStateReceiptHash: h("root-state"),
		loadedSessionIdHash: ackActor.savedSessionIdHash,
		observedProducerSeq: 4,
		observedAckedProducerSeq: 4,
		sourceAcceptedProducerSeq: 4,
		orderedFlushReceiptHash: h("flush"),
	},
	evidenceKey,
);
const header = {
	version: 2,
	authorityClass: "platform-proof-request",
	platformIssuerId: "fixture-platform",
	keyId: "platform-request",
	keyRevision: 1,
	registryRevision: 1,
	backendDeploymentId: context.backendDeploymentId,
	purpose: "execution-recovery",
	audience: "phantom:authority:fixture-deployment:v2",
	nonce: "A".repeat(43),
	issuedAt: 2000,
	expiresAt: 32000,
};
const initial = signExecutionProofRequest(
	{
		...header,
		action: "initial-admission",
		subject: {
			...reservation,
			attemptId: "fixture-initial-attempt",
			epoch: 1,
			bootId: "fixture-initial-boot",
			originalAdmissionReceiptId: "fixture-first-admission",
			originalDeadlineReceiptId: "fixture-first-deadline",
			originalFundingReceiptId: "fixture-first-funding",
		},
	},
	requestKey,
);
const recovery = signExecutionProofRequest(
	{
		...header,
		action: "recovery-admission",
		subject: {
			...reservation,
			committedRecoveryReceiptId: "fixture-resume",
			predecessorAttemptId: "fixture-old-attempt",
			predecessorEpoch: 1,
			predecessorBootId: "fixture-old-boot",
			predecessorErasureReceiptId: "fixture-erasure",
			backupBindingHash: h("backup"),
			savedSessionIdHash: ackActor.savedSessionIdHash,
		},
	},
	requestKey,
);
const current = signExecutionProofRequest(
	{
		...header,
		action: "current-authorization",
		subject: {
			...assigned,
			executionAction: "start-restored",
			expectedStageReceiptId: "fixture-auth-installed",
			credentialBindingHash: h("credential"),
			credentialAuthorizationRevision: 17,
			controllerReadyEvidence: ready,
		},
	},
	requestKey,
);
const publicationSubject = {
	...assigned,
	publicationId: "fixture-publication",
	publicationContentHash: "0".repeat(64),
	controllerReadyEvidence: ready,
	controllerLoadEvidence: load,
	savedSessionIdHash: ackActor.savedSessionIdHash,
	committedRecoveryReceiptId: "fixture-resume",
};
publicationSubject.publicationContentHash =
	executionReadyPublicationContentHash({ subject: publicationSubject });
const publication = signExecutionReadyPublication(
	{ ...header, action: "publish-ready", subject: publicationSubject },
	requestKey,
);
const loadRequest = signExecutionProofRequest(
	{
		...header,
		action: "load-ready",
		subject: {
			...assigned,
			expectedStageReceiptId: "fixture-ready",
			savedSessionIdHash: ackActor.savedSessionIdHash,
			readyPublicationReceiptId: publicationSubject.publicationId,
			controllerLoadEvidenceHash: executionCanonicalHash(
				"controller-load-evidence",
				load,
			),
			controllerReadyEvidence: ready,
		},
	},
	requestKey,
);
const facts = {
	ownerRevision: 11,
	repositoryAuthorizationRevision: 13,
	credentialAuthorizationRevision: 17,
	configurationPolicyRevision: 19,
	credentialBindingHash: h("credential"),
	policyPublicationHash: h("published-policy"),
	applicationRuntimeSha256: assigned.applicationRuntimeSha256,
	current: true,
};
function response(request: typeof initial, proof: unknown) {
	return signExecutionProofResponse(
		{
			version: 2,
			authorityClass: "backend-proof-response",
			issuerId: "fixture-backend",
			issuerRevision: 1,
			keyId: "backend-response",
			keyRevision: 1,
			registryRevision: 1,
			backendDeploymentId: context.backendDeploymentId,
			purpose: "execution-recovery",
			action: request.action,
			audience: request.audience,
			nonce: request.nonce,
			requestHash: request.requestHash,
			subjectHash: executionProofSubjectHash(request),
			subject: request.subject,
			issuedAt: 2100,
			expiresAt: 32000,
			proof,
		},
		backendKey,
	);
}
const admission = {
	...facts,
	reservationId: reservation.reservationId,
	originalExecutionExpiresAt: 100000,
	parentContentHash: reservation.parentContentHash,
	parentContentRevision: 1,
};
const initialResponse = response(initial, {
	...admission,
	admissionReceiptId: "fixture-first-admission",
	funding: {
		kind: "initial",
		heldSandbox: true,
		heldTurn: true,
		dailyTurnDebit: 1,
		sandboxReservationId: reservation.reservationId,
		turnReservationId: "fixture-first-turn",
		policyReceiptId: "fixture-first-funding",
	},
});
const recoveryResponse = response(recovery, {
	...admission,
	admissionReceiptId: "fixture-resume",
	committedRecoveryReceiptId: "fixture-resume",
	predecessorErasureReceiptId: "fixture-erasure",
	funding: {
		kind: "recovery",
		heldSandbox: true,
		heldTurn: false,
		dailyTurnDebit: 0,
		sandboxReservationId: reservation.reservationId,
		turnReservationId: null,
	},
});
const currentResponse = response(current, {
	...facts,
	controllerReadyEvidenceHash: executionCanonicalHash(
		"controller-ready-evidence",
		ready,
	),
	expectedStageReceiptId: "fixture-auth-installed",
});
const loadResponse = response(loadRequest, {
	...facts,
	readyPublicationReceiptId: publicationSubject.publicationId,
	controllerReadyEvidenceHash: executionCanonicalHash(
		"controller-ready-evidence",
		ready,
	),
	controllerLoadEvidenceHash: executionCanonicalHash(
		"controller-load-evidence",
		load,
	),
	...rawAck.digests,
	readyAt: 2100,
});
const publicationResponse = signExecutionReadyPublicationResponse(
	{
		version: 2,
		authorityClass: "backend-proof-response",
		issuerId: "fixture-backend",
		issuerRevision: 1,
		keyId: "backend-response",
		keyRevision: 1,
		registryRevision: 1,
		backendDeploymentId: context.backendDeploymentId,
		purpose: "execution-recovery",
		action: "publish-ready",
		audience: publication.audience,
		nonce: publication.nonce,
		requestHash: publication.requestHash,
		subjectHash: executionProofSubjectHash(publication),
		issuedAt: 2100,
		expiresAt: 32000,
		publicationId: publicationSubject.publicationId,
		publicationContentHash: publicationSubject.publicationContentHash,
		readyPublicationReceiptId: publicationSubject.publicationId,
		controllerReadyEvidenceHash: executionCanonicalHash(
			"controller-ready-evidence",
			ready,
		),
		controllerLoadEvidenceHash: executionCanonicalHash(
			"controller-load-evidence",
			load,
		),
		savedSessionIdHash: ackActor.savedSessionIdHash,
		recoveryReadyAckHash: rawAck.digests.recoveryReadyAckHash,
		readyEventSeq: 9,
		committedAt: 2100,
		disposition: "new",
	},
	backendKey,
);
const requests = { initial, recovery, current, load: loadRequest };
const responses = {
	initial: initialResponse,
	recovery: recoveryResponse,
	current: currentResponse,
	load: loadResponse,
};
for (const key of ["initial", "recovery", "current", "load"] as const) {
	verifyPlatformExecutionProofRequest(requests[key], context, 2200);
	verifyExecutionProofResponse(responses[key], requests[key], context, 2200);
}
verifyExecutionReadyPublication(publication, context, 2200);
verifyExecutionReadyPublicationResponse(
	publicationResponse,
	publication,
	context,
	2200,
);
const vector = {
	kind: "PUBLIC-SYNTHETIC-WIRE-VECTORS-NOT-TRUST-ENROLLMENT",
	version: 2,
	verificationNow: 2200,
	context,
	rawAck,
	controllerReadyEvidence: ready,
	controllerLoadEvidence: load,
	requests,
	responses,
	publication,
	publicationResponse,
	negativeVectors: negativeAckVectors(),
	negativeCases: [
		"zero-producer-ready",
		"recomputed-first-claim",
		"recomputed-first-raw-ack",
		"wrong-role-key",
		"old-controller-replay",
	],
};
const serialized = JSON.stringify(vector, null, "\t") + "\n";
if (serialized.includes("PRIVATE KEY"))
	throw new Error("Private fixture key escaped");
writeFileSync(
	new URL(
		"../packages/sandbox-core/src/execution-proof.vectors.json",
		import.meta.url,
	),
	serialized,
);
console.log(
	"Verified public execution-proof vectors generated; no private key or enrollment records emitted",
);
function negativeAckVectors() {
	const producer = {
		...rawAck.orderedProducerAck,
		producerSeq: 0,
		lastAcceptedEventDigest: null,
	};
	const producerHash = executionOrderedProducerAckHash(producer);
	const zeroReady = {
		...rawAck.recoveryReadyAck,
		orderedProducerAckHash: producerHash,
	};
	const zero = {
		...rawAck,
		orderedProducerAck: producer,
		recoveryReadyAck: zeroReady,
		digests: {
			...rawAck.digests,
			orderedProducerAckHash: producerHash,
			recoveryReadyAckHash: executionRecoveryReadyAckHash(zeroReady),
		},
	};
	if (executionRawReadyAckSchema.safeParse(zero).success)
		throw new Error("Zero-producer ready accepted");
	const changedClaim = {
		...rawAck.runnerClaim,
		acceptedAt: rawAck.runnerClaim.acceptedAt + 1,
	};
	const changedClaimHash = executionRunnerClaimHash(changedClaim);
	const changedReady = {
		...rawAck.recoveryReadyAck,
		rawAckAt: rawAck.recoveryReadyAck.rawAckAt + 1,
	};
	return {
		zeroProducerReady: { candidate: zero, expected: "schema-denied" },
		recomputedFirstClaim: {
			actor: ackActor,
			candidate: changedClaim,
			candidateHash: changedClaimHash,
			requiredStoredFirstHash: rawAck.digests.runnerClaimHash,
			expected: "deny-overwrite-in-authoritative-source-CAS",
		},
		recomputedFirstRawAck: {
			actor: ackActor,
			candidate: changedReady,
			candidateHash: executionRecoveryReadyAckHash(changedReady),
			requiredStoredFirstHash: rawAck.digests.recoveryReadyAckHash,
			expected: "deny-overwrite-in-authoritative-source-CAS",
		},
	};
}
