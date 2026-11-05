import {
	createHash,
	createPrivateKey,
	createPublicKey,
	sign,
} from "node:crypto";

import {
	executionCanonicalHash,
	executionSignedBytes,
} from "@/execution-authority.js";
import {
	executionControlPlanHash,
	signExecutionControlPlanReply,
	signExecutionControlPlanRequest,
} from "@/execution-control-plan.js";
import {
	executionControlAssertionHash,
	executionControlUseRequestSchema,
	projectExecutionControlPlanReply,
	signExecutionControlClaimUse,
} from "@/execution-control-use.js";
import { signExecutionControlRequest } from "@/execution-control.js";
import { signControllerReadyEvidence } from "@/execution-proof-auth.js";

import { executionControlPlanFixture } from "./execution-control-plan.fixture.js";

import type { ExecutionControlPlanReply } from "@/execution-control-plan.js";
import type { ExecutionAssertion } from "@/execution-control.js";
import type { ExecutionRootSnapshot } from "@/execution-root-authorization.js";

function publicKeySeed(seed: number): string {
	return createPrivateKey({
		key: Buffer.concat([
			Buffer.from("302e020100300506032b657004220420", "hex"),
			Buffer.alloc(32, seed),
		]),
		type: "pkcs8",
		format: "der",
	})
		.export({ type: "pkcs8", format: "pem" })
		.toString();
}
/** Entirely PUBLIC SYNTHETIC. Claim commitment is a draft use PROJECTION, not persisted production provenance or a live handle. */
export function executionControlUseFixture(
	action: ExecutionAssertion["action"] = "bootstrap-pinned",
	large = false,
	useNonceByte: number = 0x61,
) {
	const f = executionControlPlanFixture(action),
		platformPrivateKey = publicKeySeed(0x43),
		evidencePrivateKey = publicKeySeed(0x44);
	const trust = structuredClone(f.trust),
		evidence = trust.keys.find((k) => k.role === "controller-evidence")!;
	evidence.publicKey = createPublicKey(evidencePrivateKey)
		.export({ type: "spki", format: "pem" })
		.toString();
	const { signature: _readySignature, ...readyInput } =
		f.request.subject.controllerReadyEvidence;
	const ready = signControllerReadyEvidence(readyInput, evidencePrivateKey);
	const subject = { ...f.request.subject, controllerReadyEvidence: ready };
	const businessBody = structuredClone(f.control.context.businessBody);
	if (action === "transfer-chunk" && large) {
		const chunkBase64 = Buffer.alloc(196608, 0x6a).toString("base64");
		if (!("chunkBase64" in businessBody.body)) {
			throw new Error("Synthetic chunk missing");
		}
		Object.assign(businessBody.body, {
			chunkBase64,
			chunkSha256: createHash("sha256").update(chunkBase64).digest("hex"),
			ciphertextSha256: createHash("sha256")
				.update(Buffer.from(chunkBase64, "base64"))
				.digest("hex"),
		});
	}
	const preClaimPin = { ...f.control.context.pin, subject };
	const heldRequest = signExecutionControlRequest(
		{
			...f.control.input,
			...businessBody,
			assertion: { ...f.control.input.assertion, pin: preClaimPin },
		},
		f.backendPrivateKey,
	);
	const claimId = executionCanonicalHash("execution-control-claim-id", {
		allocationId: heldRequest.assertion.allocationId,
		attemptId: heldRequest.assertion.attemptId,
		nonce: heldRequest.assertion.nonce,
		requestHash: heldRequest.assertion.requestHash,
	});
	const request = executionControlUseRequestSchema.parse({
		version: 2,
		authorityClass: "root-control-use-request",
		purpose: "execution-recovery",
		audience: "ploy:execution-control:v1",
		executionAssertion: heldRequest.assertion,
		claimId,
		nonce: Buffer.alloc(32, useNonceByte).toString("base64url"),
		issuedAt: 2250,
		expiresAt: 2450,
	});

	const planInput = {
		...f.input,
		subject,
		controlRequestHash: heldRequest.assertion.requestHash,
		nonce: request.nonce,
		issuedAt: request.issuedAt,
		expiresAt: request.expiresAt,
	};
	const draftPlanRequest = signExecutionControlPlanRequest(
		planInput,
		platformPrivateKey,
	);
	const planReplyInput = {
		...f.replyInput,
		request: draftPlanRequest,
		businessBody,
		issuedAt: 2251,
		expiresAt: request.expiresAt,
	};
	const planHash = executionControlPlanHash({
		...planReplyInput,
		signature: "A".repeat(86),
	} as ExecutionControlPlanReply);
	const legacyClaim = {
		id: claimId,
		action,
		scopeHash: heldRequest.assertion.scopeHash,
		controllerInstanceId: heldRequest.assertion.controllerInstanceId,
		rootBootId: heldRequest.assertion.rootBootId,
		requestHash: heldRequest.assertion.requestHash,
		idempotencyKey: heldRequest.assertion.idempotencyKey,
		nonceHash: executionCanonicalHash(
			"execution-control-nonce",
			heldRequest.assertion.nonce,
		),
		planOperationId: planReplyInput.operationId,
		planRevision: planReplyInput.planRevision,
		planHash,
		claimedAt: 2200,
		authorityExpiresAt: heldRequest.assertion.expiresAt,
		preClaimCasRevision: preClaimPin.attemptCasRevision,
		claimCasRevision: preClaimPin.attemptCasRevision + 1,
		state: "intent" as const,
		...(action === "transfer-chunk" && "chunkBase64" in businessBody.body
			? {
					chunk: {
						index: businessBody.body.index,
						sha256: businessBody.body.chunkSha256,
						encodedBytes: businessBody.body.chunkBase64.length,
						manifestHash: businessBody.body.transferManifestHash,
					},
				}
			: {}),
	};
	const claim = {
		...legacyClaim,
		executionAssertionHash: executionControlAssertionHash(
			heldRequest.assertion,
		),
	};
	const planRequest = signExecutionControlPlanRequest(
		{
			...planInput,
			mode: "check",
			expectedPlan: {
				operationId: claim.planOperationId,
				planRevision: claim.planRevision,
				planHash,
			},
		},
		platformPrivateKey,
	);
	const fullPlanReply = signExecutionControlPlanReply(
		{ ...planReplyInput, request: planRequest, planHash },
		f.backendPrivateKey,
	);
	const postClaimPin = {
		...preClaimPin,
		attemptCasRevision: claim.claimCasRevision,
	};
	const unsignedSnapshot = {
		version: 2,
		authorityClass: "platform-execution-snapshot",
		platformIssuerId: evidence.issuerId,
		keyId: evidence.keyId,
		keyRevision: evidence.keyRevision,
		registryRevision: evidence.registryRevision,
		backendDeploymentId: trust.backendDeploymentId,
		purpose: "execution-recovery",
		audience: "ploy:execution-control:v1",
		request: {
			version: 2,
			purpose: "execution-recovery",
			audience: "ploy:execution-control:v1",
			pin: postClaimPin,
			controlRequestHash: heldRequest.assertion.requestHash,
			nonce: request.nonce,
			issuedAt: request.issuedAt,
			expiresAt: request.expiresAt,
		},
		current: true,
		credentialCurrent: true,
		upstreamAuthorizationProofHash: "a".repeat(64),
		issuedAt: 2252,
		expiresAt: request.expiresAt,
	};
	const snapshot = {
		...unsignedSnapshot,
		signature: sign(
			null,
			executionSignedBytes(unsignedSnapshot),
			evidencePrivateKey,
		).toString("base64url"),
	} as ExecutionRootSnapshot;
	const claimUseInput = {
		version: 2,
		authorityClass: "platform-control-claim-use",
		purpose: "execution-recovery",
		audience: "ploy:execution-control:v1",
		platformIssuerId: evidence.issuerId,
		keyId: evidence.keyId,
		keyRevision: evidence.keyRevision,
		registryRevision: evidence.registryRevision,
		backendDeploymentId: trust.backendDeploymentId,
		request,
		claim,
		preClaimPin,
		postClaimPin,
		sourcePlanReplyHash: executionCanonicalHash(
			"execution-control-plan-reply",
			fullPlanReply,
		),
		resourceSnapshotHash: executionCanonicalHash(
			"execution-control-resource-snapshot",
			snapshot,
		),
		observedAt: 2253,
		expiresAt: request.expiresAt,
	};
	const claimUse = signExecutionControlClaimUse(
			claimUseInput,
			evidencePrivateKey,
		),
		planReplyProjection = projectExecutionControlPlanReply(
			fullPlanReply,
			planRequest,
			trust,
			2253,
		);
	return {
		heldRequest,
		request,
		claim,
		legacyClaim,
		fullPlanReply,
		trust,
		bundle: { snapshot, planReplyProjection, claimUse },
		claimUseInput,
		evidencePrivateKey,
		backendPrivateKey: f.backendPrivateKey,
		platformPrivateKey,
		now: 2260,
	};
}
