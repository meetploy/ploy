import { describe, expect, it } from "vitest";

import { executionProofRequestSchema } from "./execution-proof-contract.js";

const hash = "a".repeat(64);
const actor = {
	organizationId: "organization",
	projectId: "project",
	trustedBackendOwnerId: "operator",
	backendPrincipalId: "backend-service",
	allocationIssuerId: "backend-issuer",
	allocationId: "allocation",
	tenantId: "tenant",
	taskOwnerId: "resource-owner",
	repositoryAuthorizationId: "repository-grant",
	taskId: "task",
	conversationId: "saved-conversation",
	attemptId: "attempt",
	epoch: 1,
	bootId: "runner-boot",
};
function initial() {
	return {
		version: 2,
		authorityClass: "platform-proof-request",
		platformIssuerId: "platform",
		keyId: "request-key",
		keyRevision: 1,
		registryRevision: 1,
		backendDeploymentId: "backend-deployment",
		purpose: "execution-recovery",
		action: "initial-admission",
		audience: "phantom:authority:backend-deployment:v2",
		nonce: "a".repeat(43),
		issuedAt: 1000,
		expiresAt: 31000,
		requestHash: hash,
		signature: "a".repeat(86),
		subject: {
			...actor,
			reservationIntentHash: hash,
			parentContentHash: hash,
			parentContentRevision: 1,
			executionExpiresAt: 100000,
			contentHash: hash,
			applicationRuntimeSha256: hash,
			conversationId: "saved-conversation",
			originalAdmissionReceiptId: "first-admission",
			originalDeadlineReceiptId: "original-deadline",
			originalFundingReceiptId: "first-policy-funding",
			reservationId: "sandbox-reservation",
		},
	};
}

describe("private execution proof wire contract", () => {
	it("accepts an initial pre-assignment request without fabricated controller IDs", () => {
		expect(executionProofRequestSchema.parse(initial()).action).toBe(
			"initial-admission",
		);
	});
	it.each([
		"physicalSandboxId",
		"assignedScopeHash",
		"controllerInstanceId",
		"rootBootId",
	])("rejects unknown initial %s", (field) => {
		const request = initial();
		expect(() =>
			executionProofRequestSchema.parse({
				...request,
				subject: { ...request.subject, [field]: "caller-echo" },
			}),
		).toThrow();
	});
	it("does not accept terminal purpose or another backend audience", () => {
		expect(() =>
			executionProofRequestSchema.parse({ ...initial(), purpose: "terminal" }),
		).toThrow();
		expect(() =>
			executionProofRequestSchema.parse({
				...initial(),
				audience: "phantom:authority:other:v2",
			}),
		).toThrow();
	});
	it("requires the distinct assigned/evidenced subject for current authorization and ready", () => {
		for (const action of ["current-authorization", "load-ready"]) {
			expect(() =>
				executionProofRequestSchema.parse({ ...initial(), action }),
			).toThrow();
		}
	});
	it("requires actual predecessor deletion and recovery admission for a recovery reservation", () => {
		expect(() =>
			executionProofRequestSchema.parse({
				...initial(),
				action: "recovery-admission",
			}),
		).toThrow();
	});
	it.each([
		{ expiresAt: 31001 },
		{ expiresAt: 999 },
		{ keyRevision: 0 },
		{ registryRevision: 9007199254740992 },
		{ signature: "padded=" },
		{ nonce: "short" },
		{ authorityClass: "backend-proof-response" },
		{ extra: "unknown" },
	])("rejects malformed or overbroad request %j", (patch) => {
		expect(() =>
			executionProofRequestSchema.parse({ ...initial(), ...patch }),
		).toThrow();
	});
});
