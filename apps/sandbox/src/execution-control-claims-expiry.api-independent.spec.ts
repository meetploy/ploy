import { expect, it, vi } from "vitest";

import {
	executionCanonicalHash,
	executionControlClaimSchema,
	executionProofSubjectHash,
	executionRegistrationPublicTrust,
	signExecutionProofResponse,
	verifyPlatformExecutionProofRequest,
} from "@meetploy/sandbox-core";

import { PrivateExecutionRootPlatform } from "./execution-root-platform.js";
import { fixture } from "./testing/execution-controller.fixture.js";

it("an expired persisted intent cannot become a fresh private platform permit from resource authority alone", async () => {
	const f = fixture();
	const evidence = await f.service.install(f.scope, f.initial.attemptId);
	const now = Date.now(),
		hash = "a".repeat(64);
	const before = f.attempt(),
		row = structuredClone(before);
	row.casRevision++;
	row.journal.controlClaims = [
		executionControlClaimSchema.parse({
			id: "SYNTHETIC_EXPIRED_CLAIM",
			action: "bootstrap-pinned",
			scopeHash: row.assignedScopeHash,
			controllerInstanceId: evidence.subject.controllerInstanceId,
			rootBootId: evidence.subject.rootBootId,
			requestHash: hash,
			idempotencyKey: "expired-bootstrap",
			nonceHash: "b".repeat(64),
			planOperationId: "SYNTHETIC_PLAN_NO_AUTHORITY",
			planRevision: 1,
			planHash: "c".repeat(64),
			claimedAt: now - 2000,
			authorityExpiresAt: now - 1,
			preClaimCasRevision: before.casRevision,
			claimCasRevision: row.casRevision,
			state: "intent",
		}),
	];
	row.journal.slots["application-bootstrap"] = {
		requestHash: hash,
		idempotencyKey: "expired-bootstrap",
		state: "intent",
	};
	await f.options.store.withAllocationLock(f.scope, () =>
		f.options.store.updateAttempt(f.scope, before.casRevision, row),
	);
	const subject = {
		...evidence.subject,
		executionAction: "bootstrap-pinned" as const,
		expectedStageReceiptId: evidence.subject.controllerRegistrationId,
		credentialBindingHash: hash,
		credentialAuthorizationRevision: 1,
		controllerReadyEvidence: evidence,
	};
	const pin = {
		subject,
		issuerId: f.issuer.id,
		issuerRevision: f.issuer.issuerRevision,
		keyRevision: f.issuer.keyRevision,
		revocationRevision: f.issuer.issuerRevision,
		allocationCasRevision: f.allocation.casRevision,
		attemptCasRevision: row.casRevision,
		ownerRevision: 1,
		repositoryAuthorizationRevision: 1,
		configurationPolicyRevision: 1,
		policyPublicationHash: hash,
		controllerRegistrationRevision: evidence.registrationRevision,
	};
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		const request = verifyPlatformExecutionProofRequest(
			JSON.parse(String(init?.body)),
			executionRegistrationPublicTrust(f.issuer),
			now,
		);
		if (request.action !== "current-authorization") {
			throw new Error("Unexpected Source action");
		}
		return Response.json(
			signExecutionProofResponse(
				{
					version: 2,
					authorityClass: "backend-proof-response",
					issuerId: f.issuer.id,
					issuerRevision: 1,
					keyId: "backend-response",
					keyRevision: 1,
					registryRevision: 1,
					backendDeploymentId: f.issuer.backendDeploymentId,
					purpose: "execution-recovery",
					audience: request.audience,
					nonce: request.nonce,
					requestHash: request.requestHash,
					subjectHash: executionProofSubjectHash(request),
					issuedAt: now,
					expiresAt: request.expiresAt,
					action: "current-authorization",
					subject: request.subject,
					proof: {
						current: true,
						ownerRevision: 1,
						repositoryAuthorizationRevision: 1,
						credentialAuthorizationRevision: 1,
						configurationPolicyRevision: 1,
						credentialBindingHash: hash,
						policyPublicationHash: hash,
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
	const loadSigners = vi.fn(f.options.loadSigners).mockClear();
	const adapter = new PrivateExecutionRootPlatform({
		store: f.options.store,
		loadSigners,
		transport,
		clock: () => now,
		monotonic: () => 0,
	});
	await expect(adapter.authorizeTrustedOperation(pin, hash)).rejects.toThrow();
	expect(loadSigners).not.toHaveBeenCalled();
	expect(transport).not.toHaveBeenCalled();
	expect(f.runtime.exec).toHaveBeenCalledTimes(1);
});

async function boundedClaimFixture(mode: "future" | "during" | "after") {
	const f = fixture();
	const evidence = await f.service.install(f.scope, f.initial.attemptId);
	const now = Date.now(),
		hash = "a".repeat(64);
	let wall = now,
		mono = 0;
	const before = f.attempt(),
		row = structuredClone(before);
	row.casRevision++;
	row.journal.controlClaims = [
		executionControlClaimSchema.parse({
			id: "SYNTHETIC_WINDOW_CLAIM",
			action: "bootstrap-pinned",
			scopeHash: row.assignedScopeHash,
			controllerInstanceId: evidence.subject.controllerInstanceId,
			rootBootId: evidence.subject.rootBootId,
			requestHash: hash,
			idempotencyKey: "window-bootstrap",
			nonceHash: "b".repeat(64),
			planOperationId: "SYNTHETIC_PLAN_NO_AUTHORITY",
			planRevision: 1,
			planHash: "c".repeat(64),
			claimedAt: mode === "future" ? now + 1 : now - 1,
			authorityExpiresAt: now + 100,
			preClaimCasRevision: before.casRevision,
			claimCasRevision: row.casRevision,
			state: "intent",
		}),
	];
	row.journal.slots["application-bootstrap"] = {
		requestHash: hash,
		idempotencyKey: "window-bootstrap",
		state: "intent",
	};
	await f.options.store.withAllocationLock(f.scope, () =>
		f.options.store.updateAttempt(f.scope, before.casRevision, row),
	);
	const subject = {
		...evidence.subject,
		executionAction: "bootstrap-pinned" as const,
		expectedStageReceiptId: evidence.subject.controllerRegistrationId,
		credentialBindingHash: hash,
		credentialAuthorizationRevision: 1,
		controllerReadyEvidence: evidence,
	};
	const pin = {
		subject,
		issuerId: f.issuer.id,
		issuerRevision: f.issuer.issuerRevision,
		keyRevision: f.issuer.keyRevision,
		revocationRevision: f.issuer.issuerRevision,
		allocationCasRevision: f.allocation.casRevision,
		attemptCasRevision: row.casRevision,
		ownerRevision: 1,
		repositoryAuthorizationRevision: 1,
		configurationPolicyRevision: 1,
		policyPublicationHash: hash,
		controllerRegistrationRevision: evidence.registrationRevision,
	};
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		const request = verifyPlatformExecutionProofRequest(
			JSON.parse(String(init?.body)),
			executionRegistrationPublicTrust(f.issuer),
			wall,
		);
		if (request.action !== "current-authorization") {
			throw new Error("Unexpected Source action");
		}
		const response = signExecutionProofResponse(
			{
				version: 2,
				authorityClass: "backend-proof-response",
				issuerId: f.issuer.id,
				issuerRevision: 1,
				keyId: "backend-response",
				keyRevision: 1,
				registryRevision: 1,
				backendDeploymentId: f.issuer.backendDeploymentId,
				purpose: "execution-recovery",
				audience: request.audience,
				nonce: request.nonce,
				requestHash: request.requestHash,
				subjectHash: executionProofSubjectHash(request),
				issuedAt: wall,
				expiresAt: request.expiresAt,
				action: "current-authorization",
				subject: request.subject,
				proof: {
					current: true,
					ownerRevision: 1,
					repositoryAuthorizationRevision: 1,
					credentialAuthorizationRevision: 1,
					configurationPolicyRevision: 1,
					credentialBindingHash: hash,
					policyPublicationHash: hash,
					applicationRuntimeSha256: subject.applicationRuntimeSha256,
					controllerReadyEvidenceHash: executionCanonicalHash(
						"controller-ready-evidence",
						evidence,
					),
					expectedStageReceiptId: subject.expectedStageReceiptId,
				},
			},
			f.secrets[2],
		);
		if (mode === "during") {
			wall += 101;
			mono += 101;
		}
		return Response.json(response);
	});
	const loadSigners = vi.fn(f.options.loadSigners).mockClear();
	const adapter = new PrivateExecutionRootPlatform({
		store: f.options.store,
		loadSigners,
		transport,
		clock: () => wall,
		monotonic: () => mono,
	});
	return {
		adapter,
		pin,
		hash,
		transport,
		loadSigners,
		advance: () => {
			wall += 101;
			mono += 101;
		},
	};
}
it("a future claimedAt cannot authorize Source lookups or a private permit", async () => {
	const f = await boundedClaimFixture("future");
	await expect(
		f.adapter.authorizeTrustedOperation(f.pin, f.hash),
	).rejects.toThrow();
	expect(f.loadSigners).not.toHaveBeenCalled();
	expect(f.transport).not.toHaveBeenCalled();
});
it("claim expiry during Source authorization cannot produce a renewed private permit", async () => {
	const f = await boundedClaimFixture("during");
	await expect(
		f.adapter.authorizeTrustedOperation(f.pin, f.hash),
	).rejects.toThrow();
});
it("an already returned permit cannot outlive its original persisted claim window", async () => {
	const f = await boundedClaimFixture("after");
	const permit = await f.adapter.authorizeTrustedOperation(f.pin, f.hash);
	permit.assertFresh();
	f.advance();
	expect(() => permit.assertFresh()).toThrow();
});
