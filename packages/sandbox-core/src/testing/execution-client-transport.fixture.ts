import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";

import { deriveInitialExecutionAdmission } from "@/execution-admission.js";
import {
	signExecutionControlMetadataReply,
	verifyExecutionControlMetadataRequest,
} from "@/execution-control-metadata.js";
import {
	signControllerReadyEvidence,
	signExecutionProofResponse,
	verifyPlatformExecutionProofRequest,
} from "@/execution-proof-auth.js";
import {
	executionProofSubjectHash,
	initialAdmissionSubjectSchema,
} from "@/execution-proof-contract.js";
import {
	executionRegistrationPublicTrustSchema,
	signExecutionRegistrationReceipt,
	verifyExecutionRegistrationRequest,
} from "@/execution-registration.js";

import { executionControlPlanFixture } from "./execution-control-plan.fixture.js";

export type ExecutionClientKind = "proof" | "metadata" | "registration";

/** PUBLIC deterministic synthetic test keys/facts only; never enroll or configure them. */
export function executionClientTransportFixture() {
	const f = executionControlPlanFixture("bootstrap-pinned");
	const controllerKey = createPrivateKey({
		key: Buffer.concat([
			Buffer.from("302e020100300506032b657004220420", "hex"),
			Buffer.alloc(32, 0x44),
		]),
		type: "pkcs8",
		format: "der",
	});
	const controllerPrivateKey = controllerKey
		.export({ type: "pkcs8", format: "pem" })
		.toString();
	const controller = f.trust.keys.find(
		(key) => key.role === "controller-evidence",
	)!;
	controller.publicKey = createPublicKey(controllerKey)
		.export({ type: "spki", format: "pem" })
		.toString();
	const { signature: _signature, ...ready } =
		f.control.context.pin.subject.controllerReadyEvidence;
	const metadataSubject = {
		...f.control.context.pin.subject,
		controllerReadyEvidence: signControllerReadyEvidence(
			ready,
			controllerPrivateKey,
		),
	};
	const metadataPin = { ...f.control.context.pin, subject: metadataSubject };
	const vector = JSON.parse(
		readFileSync(
			new URL("../execution-proof.vectors.json", import.meta.url),
			"utf8",
		),
	) as {
		requests: { initial: { subject: unknown } };
		responses: { initial: { proof: unknown } };
	};
	const admission = JSON.parse(
		readFileSync(
			new URL("../execution-admission.vectors.json", import.meta.url),
			"utf8",
		),
	) as { initial: { input: unknown } };
	const derived = deriveInitialExecutionAdmission(admission.initial.input);
	const e = derived.descriptor.enrollment;
	const registrationTrust = executionRegistrationPublicTrustSchema.parse({
		backendDeploymentId: e.backendDeploymentId,
		organizationId: e.organizationId,
		projectId: e.projectId,
		trustedBackendOwnerId: e.trustedBackendOwnerId,
		backendPrincipalId: e.backendPrincipalId,
		allocationIssuerId: e.allocationIssuerId,
		delegationHash: e.delegationHash,
		keys: f.trust.keys.map((key) => ({
			...key,
			backendDeploymentId: e.backendDeploymentId,
			organizationId: e.organizationId,
			projectId: e.projectId,
			delegationHash: e.delegationHash,
			issuerId:
				key.role === "backend-response" ? e.allocationIssuerId : key.issuerId,
		})),
	});
	const platform = f.trust.keys.find((key) => key.role === "platform-request")!;
	const backend = f.trust.keys.find((key) => key.role === "backend-response")!;
	const reply = (kind: ExecutionClientKind, raw: string) => {
		if (kind === "proof") {
			const request = verifyPlatformExecutionProofRequest(raw, f.trust, f.now);
			return signExecutionProofResponse(
				{
					version: 2,
					authorityClass: "backend-proof-response",
					purpose: "execution-recovery",
					issuerId: backend.issuerId,
					issuerRevision: backend.issuerRevision,
					keyId: backend.keyId,
					keyRevision: backend.keyRevision,
					registryRevision: backend.registryRevision,
					backendDeploymentId: f.trust.backendDeploymentId,
					audience: request.audience,
					nonce: request.nonce,
					requestHash: request.requestHash,
					subjectHash: executionProofSubjectHash(request),
					issuedAt: f.now,
					expiresAt: request.expiresAt,
					action: request.action,
					subject: request.subject,
					proof: vector.responses.initial.proof,
				},
				f.backendPrivateKey,
			);
		}
		if (kind === "metadata") {
			const request = verifyExecutionControlMetadataRequest(
				raw,
				f.trust,
				f.now,
			);
			return signExecutionControlMetadataReply(
				{
					version: 2,
					authorityClass: "platform-execution-metadata",
					purpose: "execution-recovery",
					action: "metadata",
					audience: `backend-execution:${f.trust.backendDeploymentId}:v2`,
					platformIssuerId: controller.issuerId,
					keyId: controller.keyId,
					keyRevision: controller.keyRevision,
					registryRevision: controller.registryRevision,
					backendDeploymentId: f.trust.backendDeploymentId,
					request,
					pin: metadataPin,
					contentHash: request.assertion.contentHash,
					attemptReceiptId: "public-synthetic-attempt",
					backupBindingHash: null,
					upstreamAuthorizationProofHash: "a".repeat(64),
					metadataOnly: true,
					runtimeAvailable: false,
					issuedAt: f.now,
					expiresAt: request.assertion.expiresAt,
				},
				controllerPrivateKey,
			);
		}
		const request = verifyExecutionRegistrationRequest(
			raw,
			registrationTrust,
			f.now,
		);
		return signExecutionRegistrationReceipt(
			{
				version: 2,
				authorityClass: "platform-execution-receipt",
				purpose: "execution-recovery",
				action: request.action,
				audience: `backend-execution:${registrationTrust.backendDeploymentId}:v2`,
				platformIssuerId: platform.issuerId,
				keyId: platform.keyId,
				keyRevision: platform.keyRevision,
				registryRevision: platform.registryRevision,
				nonce: request.nonce,
				requestHash: request.requestHash,
				issuedAt: f.now,
				expiresAt: request.expiresAt,
				registration: {
					registrationId: derived.receipts.originalAdmissionReceiptId,
					allocationId: derived.allocationId,
					attemptId: derived.subject.attemptId,
					epoch: derived.subject.epoch,
					bootId: derived.subject.bootId,
					parentContentHash: derived.parentContentHash,
					reservationIntentHash: derived.reservationIntentHash,
					originalExecutionExpiresAt: derived.subject.executionExpiresAt,
					state: "reserved",
				},
			},
			f.platformPrivateKey,
		);
	};
	return {
		trust: f.trust,
		registrationTrust,
		now: f.now,
		proofSubject: initialAdmissionSubjectSchema.parse(
			vector.requests.initial.subject,
		),
		metadataSubject,
		contentHash: f.control.context.contentHash,
		descriptor: derived.descriptor,
		platformPrivateKey: f.platformPrivateKey,
		backendPrivateKey: f.backendPrivateKey,
		platform,
		backend,
		reply,
	};
}
