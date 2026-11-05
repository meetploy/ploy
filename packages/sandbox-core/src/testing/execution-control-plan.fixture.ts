import { createPrivateKey, createPublicKey } from "node:crypto";

import {
	executionControlPlanHash,
	signExecutionControlPlanRequest,
	signExecutionControlPlanReply,
} from "@/execution-control-plan.js";

import { executionControlFixture } from "./execution-control.fixture.js";

import type { ExecutionControlPlanReply } from "@/execution-control-plan.js";
import type { ExecutionAssertion } from "@/execution-control.js";

/** PUBLIC deterministic synthetic keys only. Never enroll these keys. */
export function executionControlPlanFixture(
	action: ExecutionAssertion["action"] = "start-restored",
) {
	const control = executionControlFixture(action),
		trust = structuredClone(control.context.trust);
	const key = createPrivateKey({
		key: Buffer.concat([
			Buffer.from("302e020100300506032b657004220420", "hex"),
			Buffer.alloc(32, 0x43),
		]),
		type: "pkcs8",
		format: "der",
	});
	const platformPrivateKey = key
		.export({ type: "pkcs8", format: "pem" })
		.toString();
	const platform = trust.keys.find((k) => k.role === "platform-request")!;
	platform.publicKey = createPublicKey(key)
		.export({ type: "spki", format: "pem" })
		.toString();
	const backend = trust.keys.find((k) => k.role === "backend-response")!;
	const input = {
		version: 2,
		authorityClass: "platform-control-plan-request",
		purpose: "execution-recovery",
		action: "read-control-plan",
		audience: `backend-execution:${trust.backendDeploymentId}:v2`,
		platformIssuerId: platform.issuerId,
		keyId: platform.keyId,
		keyRevision: platform.keyRevision,
		registryRevision: platform.registryRevision,
		backendDeploymentId: trust.backendDeploymentId,
		nonce: Buffer.alloc(32, 3).toString("base64url"),
		issuedAt: 2200,
		expiresAt: 2450,
		subject: control.context.pin.subject,
		contentHash: control.context.contentHash,
		idempotencyKey: control.request.assertion.idempotencyKey,
		controlRequestHash: control.request.assertion.requestHash,
		mode: "resolve",
		expectedPlan: null,
	};
	const request = signExecutionControlPlanRequest(input, platformPrivateKey);
	const replyInput = {
		version: 2,
		authorityClass: "backend-control-plan-response",
		purpose: "execution-recovery",
		action: "read-control-plan",
		audience: input.audience,
		issuerId: backend.issuerId,
		issuerRevision: backend.issuerRevision,
		keyId: backend.keyId,
		keyRevision: backend.keyRevision,
		registryRevision: backend.registryRevision,
		backendDeploymentId: trust.backendDeploymentId,
		request,
		contentHash: request.contentHash,
		operationId: `fixture-operation-${action}`,
		planRevision: 1,
		planHash: "0".repeat(64),
		businessBody: control.context.businessBody,
		current: true,
		state: "prepared",
		issuedAt: 2210,
		expiresAt: 2450,
	};
	replyInput.planHash = executionControlPlanHash({
		...replyInput,
		signature: "A".repeat(86),
	} as ExecutionControlPlanReply);
	const reply = signExecutionControlPlanReply(replyInput, control.privateKey);
	return {
		control,
		trust,
		input,
		request,
		replyInput,
		reply,
		platformPrivateKey,
		backendPrivateKey: control.privateKey,
		now: 2220,
	};
}
