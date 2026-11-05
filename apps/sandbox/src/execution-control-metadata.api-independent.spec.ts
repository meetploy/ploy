import { describe, expect, it, vi } from "vitest";

import {
	executionCanonicalHash,
	executionProofSubjectHash,
	executionRegistrationPublicTrust,
	readExecutionControlPin,
	signExecutionControlMetadataRequest,
	signExecutionProofResponse,
	verifyPlatformExecutionProofRequest,
} from "@meetploy/sandbox-core";

import { fixture } from "./testing/execution-controller.fixture.js";

async function independentMetadataFixture() {
	const f = fixture();
	const evidence = await f.service.install(f.scope, f.initial.attemptId);
	const now = Date.now();
	const hash = "a".repeat(64);
	const subject = {
		...evidence.subject,
		executionAction: "bootstrap-pinned" as const,
		expectedStageReceiptId: evidence.subject.controllerRegistrationId,
		credentialBindingHash: hash,
		credentialAuthorizationRevision: 1,
		controllerReadyEvidence: evidence,
	};
	const backend = f.issuer.publicMetadata.keys.find(
		(key) => key.role === "backend-response",
	)!;
	const request = signExecutionControlMetadataRequest(
		{
			assertion: {
				version: 2,
				authorityClass: "read",
				purpose: "execution-recovery",
				audience: "ploy:execution-read:v1",
				action: "metadata",
				issuerId: f.issuer.id,
				issuerRevision: backend.issuerRevision,
				keyId: backend.keyId,
				keyRevision: backend.keyRevision,
				registryRevision: backend.registryRevision,
				allocationId: subject.allocationId,
				attemptId: subject.attemptId,
				epoch: subject.epoch,
				bootId: subject.bootId,
				contentHash: f.attempt().binding.source.contentHash,
				scopeHash: subject.assignedScopeHash,
				allocationIssuerId: subject.allocationIssuerId,
				idempotencyKey: "independent-metadata-read",
				nonce: Buffer.alloc(32, 12).toString("base64url"),
				issuedAt: now,
				expiresAt: now + 30000,
			},
			subject,
		},
		f.secrets[2],
	);
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		const proofRequest = verifyPlatformExecutionProofRequest(
			JSON.parse(String(init?.body)),
			executionRegistrationPublicTrust(f.issuer),
			now,
		);
		if (proofRequest.action !== "current-authorization") {
			throw new Error("unexpected action");
		}
		return Response.json(
			signExecutionProofResponse(
				{
					version: 2,
					authorityClass: "backend-proof-response",
					issuerId: f.issuer.id,
					issuerRevision: backend.issuerRevision,
					keyId: backend.keyId,
					keyRevision: backend.keyRevision,
					registryRevision: backend.registryRevision,
					backendDeploymentId: f.issuer.backendDeploymentId,
					purpose: "execution-recovery",
					audience: proofRequest.audience,
					nonce: proofRequest.nonce,
					requestHash: proofRequest.requestHash,
					subjectHash: executionProofSubjectHash(proofRequest),
					issuedAt: now,
					expiresAt: proofRequest.expiresAt,
					action: "current-authorization",
					subject: proofRequest.subject,
					proof: {
						current: true,
						ownerRevision: 7,
						repositoryAuthorizationRevision: 13,
						credentialAuthorizationRevision: 1,
						configurationPolicyRevision: 19,
						credentialBindingHash: hash,
						policyPublicationHash: "c".repeat(64),
						applicationRuntimeSha256: subject.applicationRuntimeSha256,
						controllerReadyEvidenceHash: executionCanonicalHash(
							"controller-ready-evidence",
							evidence,
						),
						expectedStageReceiptId: subject.expectedStageReceiptId,
					},
				},
				f.secrets[2],
			),
		);
	});
	const loadSigners = vi.fn(async () => {
		const signers = await f.options.loadSigners();
		return signers
			? { request: signers.request, snapshot: signers.evidence }
			: null;
	});
	return {
		...f,
		request,
		transport,
		loadSigners,
		now,
		options: {
			store: f.options.store,
			transport,
			loadSigners,
			clock: () => now,
			monotonic: () => 0,
		},
	};
}

describe("independent authoritative metadata checks committed controller evidence", () => {
	it("accepts a healthy actual synthetic controller commit before fault injection", async () => {
		const f = await independentMetadataFixture();
		const result = await readExecutionControlPin(f.request, f.options);
		expect(result.metadataOnly).toBe(true);
		expect(result.runtimeAvailable).toBe(false);
		expect(f.transport).toHaveBeenCalledTimes(1);
	});
	it.each([
		"wrong-evidence-hash",
		"missing-completed-at",
		"future-completed-at",
	] as const)(
		"rejects %s before Source requests or signer lookup",
		async (mode) => {
			const f = await independentMetadataFixture();
			const row = f.attempt();
			const slot = row.journal.slots["controller-install"]!;
			if (mode === "wrong-evidence-hash") {
				slot.evidenceHash = "e".repeat(64);
			}
			if (mode === "missing-completed-at") {
				delete slot.completedAt;
			}
			if (mode === "future-completed-at") {
				slot.completedAt = f.now + 1;
			}
			row.casRevision++;
			await expect(
				readExecutionControlPin(f.request, f.options),
			).rejects.toThrow("EXECUTION_CONTROL_METADATA_UNAVAILABLE");
			expect(f.transport).not.toHaveBeenCalled();
			expect(f.loadSigners).not.toHaveBeenCalled();
		},
	);
});
