import {
	signExecutionBootstrapStateRequest,
	signExecutionBootstrapStateReply,
} from "@/execution-bootstrap-state.js";

import { executionControlUseFixture } from "./execution-control-use.fixture.js";
/** PUBLIC SYNTHETIC keys and invented stage facts. Never an actual committed receipt or enrolled producer. */
export function executionBootstrapStateFixture() {
	const f = executionControlUseFixture("bootstrap-pinned");
	const ready = f.heldRequest.assertion.pin.subject.controllerReadyEvidence;
	const backend = f.trust.keys.find((k) => k.role === "backend-response")!;
	const platform = f.trust.keys.find((k) => k.role === "controller-evidence")!;
	const input = {
		version: 2,
		authorityClass: "backend-bootstrap-state-request",
		purpose: "execution-recovery",
		audience: "ploy:execution-read:v1",
		issuerId: backend.issuerId,
		issuerRevision: backend.issuerRevision,
		keyId: backend.keyId,
		keyRevision: backend.keyRevision,
		registryRevision: backend.registryRevision,
		backendDeploymentId: f.trust.backendDeploymentId,
		nonce: Buffer.alloc(32, 0x71).toString("base64url"),
		issuedAt: 2250,
		expiresAt: 2450,
		subject: { ...ready.subject, controllerReadyEvidence: ready },
		contentHash: "1".repeat(64),
		bootstrapReceiptId: "synthetic-bootstrap-receipt",
		applicationBootstrapSha256: "2".repeat(64),
		applicationRuntimeSha256: ready.subject.applicationRuntimeSha256,
		runnerClaimHash: "3".repeat(64),
		acceptedAt: 2200,
		savedSessionIdHash: "4".repeat(64),
	};
	const request = signExecutionBootstrapStateRequest(
		input,
		f.backendPrivateKey,
	);
	const expected = {
		state: "committed" as const,
		bootstrapReceiptId: input.bootstrapReceiptId,
		controlRequestHash: f.heldRequest.assertion.requestHash,
		evidenceHash: "5".repeat(64),
		claimId: f.claim.id,
		executionAssertionHash: f.claim.executionAssertionHash,
		completedAt: 2245,
		applicationBootstrapSha256: input.applicationBootstrapSha256,
		applicationRuntimeSha256: input.applicationRuntimeSha256,
		runnerClaimHash: input.runnerClaimHash,
		acceptedAt: input.acceptedAt,
		savedSessionIdHash: input.savedSessionIdHash,
		rootProcess: { pid: 100, startTicks: "123" },
		runtimeProcess: { pid: 101, startTicks: "124", uid: 10001 as const },
		configSha256: "6".repeat(64),
	};
	const replyInput = {
		version: 2,
		authorityClass: "platform-bootstrap-state",
		purpose: "execution-recovery",
		audience: `backend-execution:${f.trust.backendDeploymentId}:v2`,
		platformIssuerId: platform.issuerId,
		keyId: platform.keyId,
		keyRevision: platform.keyRevision,
		registryRevision: platform.registryRevision,
		backendDeploymentId: f.trust.backendDeploymentId,
		request,
		bootstrap: structuredClone(expected),
		registration: {
			current: true,
			controllerReadyEvidence: ready,
			controllerRegistrationId: ready.subject.controllerRegistrationId,
			registrationRevision: ready.registrationRevision,
			issuerId: backend.issuerId,
			issuerRevision: backend.issuerRevision,
			keyRevision: backend.keyRevision,
			revocationRevision: backend.issuerRevision,
			rootBootId: ready.subject.rootBootId,
			controllerInstanceId: ready.subject.controllerInstanceId,
			assignedScopeHash: ready.subject.assignedScopeHash,
		},
		allocationCasRevision: 9,
		attemptCasRevision: 12,
		observedAt: 2253,
		expiresAt: 2450,
		metadataOnly: true,
		runtimeAvailable: false,
	};
	const reply = signExecutionBootstrapStateReply(
		replyInput,
		f.evidencePrivateKey,
	);
	return {
		input,
		request,
		expected,
		replyInput,
		reply,
		trust: f.trust,
		backendPrivateKey: f.backendPrivateKey,
		evidencePrivateKey: f.evidencePrivateKey,
		now: 2260,
	};
}
