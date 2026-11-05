import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";

import { signExecutionControlRequest } from "@/execution-control.js";
import { executionBackupBindingSchema } from "@/execution-control.js";
import {
	currentAuthorizationSubjectSchema,
	recoveryAdmissionSubjectSchema,
} from "@/execution-proof-contract.js";
import { executionSavedSessionIdHash } from "@/execution-proof-digests.js";
import { executionRegistrationPublicTrustSchema } from "@/execution-registration.js";
import { executionRootAuthorizationPinSchema } from "@/execution-root-authorization.js";

import type {
	ExecutionAssertion,
	ExecutionControlRequest,
	ExecutionControlVerificationContext,
} from "@/execution-control.js";

/** PUBLIC SYNTHETIC fixture only: no enrollment, real key, archive, Source receipt or effect. */
export function executionControlFixture(
	action: ExecutionAssertion["action"] = "start-restored",
) {
	const vector = JSON.parse(
		readFileSync(
			new URL("../execution-proof.vectors.json", import.meta.url),
			"utf8",
		),
	) as {
		context: unknown;
		requests: { current: { subject: unknown }; recovery: { subject: unknown } };
	};
	const h = (value: string) =>
		createHash("sha256")
			.update(`PUBLIC-SYNTHETIC-CONTROL:${value}`)
			.digest("hex");
	// Public, deterministic test seed. Never configure this key in any runtime.
	const key = createPrivateKey({
		key: Buffer.concat([
			Buffer.from("302e020100300506032b657004220420", "hex"),
			Buffer.alloc(32, 0x42),
		]),
		type: "pkcs8",
		format: "der",
	});
	const privateKey = key.export({ type: "pkcs8", format: "pem" }).toString();
	const trust = executionRegistrationPublicTrustSchema.parse(vector.context);
	const backend = trust.keys.find((value) => value.role === "backend-response");
	if (!backend) {
		throw new Error("Synthetic backend metadata missing");
	}
	backend.publicKey = createPublicKey(key)
		.export({ type: "spki", format: "pem" })
		.toString();
	const source = recoveryAdmissionSubjectSchema.parse(
		vector.requests.recovery.subject,
	);
	const subject = currentAuthorizationSubjectSchema.parse(
		vector.requests.current.subject,
	);
	subject.executionAction = action;
	subject.expectedStageReceiptId = `fixture-${action}-prior`;
	const pin = executionRootAuthorizationPinSchema.parse({
		subject,
		issuerId: trust.allocationIssuerId,
		issuerRevision: backend.issuerRevision,
		keyRevision: backend.keyRevision,
		revocationRevision: backend.issuerRevision,
		allocationCasRevision: 7,
		attemptCasRevision: 11,
		ownerRevision: 1,
		repositoryAuthorizationRevision: 1,
		configurationPolicyRevision: 1,
		policyPublicationHash: h("policy"),
		controllerRegistrationRevision:
			subject.controllerReadyEvidence.registrationRevision,
	});
	const chunkBase64 = Buffer.from(
		"PUBLIC SYNTHETIC CIPHERTEXT, NOT AN AEAD ARCHIVE",
	).toString("base64");
	const ciphertextSha256 = createHash("sha256")
		.update(Buffer.from(chunkBase64, "base64"))
		.digest("hex");
	const savedSessionIdHash = executionSavedSessionIdHash(
		"11111111-1111-4111-8111-111111111111",
	);
	const backup = executionBackupBindingSchema.parse({
		context: {
			tenantId: source.tenantId,
			ownerId: source.taskOwnerId,
			taskId: source.taskId,
			conversationId: source.conversationId,
			attemptId: source.predecessorAttemptId,
			epoch: source.predecessorEpoch,
			generation: "fixture-generation",
			lastSeq: 1,
			revision: "b".repeat(40),
			contentHash: source.contentHash,
		},
		originalBootId: source.predecessorBootId,
		savedSessionIdHash,
		catalogPublicationReceiptId: "fixture-catalog-publication",
		catalogPublicationBoundaryHash: h("catalog-boundary"),
		envelopeVersion: 1 as const,
		envelopeManifestSha256: h("raw-source-manifest"),
		ciphertextSha256,
		nonce: Buffer.alloc(12, 0xff).toString("base64"),
		tag: Buffer.alloc(16, 0xfe).toString("base64"),
	});
	const bodies: Record<
		ExecutionAssertion["action"],
		ExecutionControlRequest["body"]
	> = {
		"bootstrap-pinned": {
			bootstrapSha256: h("bootstrap"),
			applicationRuntimeSha256: subject.applicationRuntimeSha256,
		},
		"transfer-chunk": {
			transferId: "fixture-transfer",
			index: 0,
			count: 1,
			chunkSha256: createHash("sha256")
				.update(chunkBase64, "utf8")
				.digest("hex"),
			transferManifestHash: h("transfer-manifest"),
			ciphertextSha256,
			chunkBase64,
		},
		restore: {
			backup,
			exactPredecessorErasureReceiptId: source.predecessorErasureReceiptId,
			transferManifestReceiptId: "fixture-transfer-manifest-receipt",
			savedSessionEnvelopeId: "fixture-private-session-reference",
			restoreKeyEnvelopeId: "fixture-private-restore-key-reference",
		},
		"install-current-auth": {
			credentialBindingHash: subject.credentialBindingHash,
			credentialAuthorizationRevision: subject.credentialAuthorizationRevision,
			credentialCapsuleSha256: h("not-an-implemented-auth-format"),
			credentialCapsuleByteLength: 128,
		},
		"start-restored": {
			savedSessionIdHash,
			applicationRuntimeSha256: subject.applicationRuntimeSha256,
			runnerClaimHash: h("runner-claim"),
		},
	};
	const businessBody = {
		attemptReceiptId: "fixture-attempt-ready",
		expectedStageReceiptId: subject.expectedStageReceiptId,
		runtimeSha256: subject.applicationRuntimeSha256,
		backupBindingHash: source.backupBindingHash,
		body: bodies[action],
	};
	const input = {
		...businessBody,
		assertion: {
			version: 2,
			authorityClass: "execution",
			purpose: "execution-recovery",
			audience: "ploy:execution-control:v1",
			issuerId: trust.allocationIssuerId,
			issuerRevision: backend.issuerRevision,
			keyId: backend.keyId,
			keyRevision: backend.keyRevision,
			registryRevision: backend.registryRevision,
			allocationId: subject.allocationId,
			attemptId: subject.attemptId,
			epoch: subject.epoch,
			bootId: subject.bootId,
			contentHash: source.contentHash,
			idempotencyKey: `fixture-${action}`,
			controllerInstanceId: subject.controllerInstanceId,
			action,
			scopeHash: subject.assignedScopeHash,
			rootBootId: subject.rootBootId,
			credentialBindingHash: subject.credentialBindingHash,
			credentialAuthorizationRevision: subject.credentialAuthorizationRevision,
			pin,
			issuedAt: 2000,
			expiresAt: 32000,
			nonce: Buffer.alloc(32, 1).toString("base64url"),
		},
	};
	const request = signExecutionControlRequest(input, privateKey);
	const context: ExecutionControlVerificationContext = {
		trust,
		pin,
		contentHash: source.contentHash,
		action,
		businessBody: structuredClone(businessBody),
	};
	return { request, input, context, privateKey, now: 2200, backup, h };
}
