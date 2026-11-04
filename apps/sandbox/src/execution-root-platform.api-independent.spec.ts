import { describe, expect, it, vi } from "vitest";

import {
	executionCanonicalHash,
	executionProofSubjectHash,
	signExecutionProofResponse,
	verifyPlatformExecutionProofRequest,
} from "@meetploy/sandbox-core";

import { PrivateExecutionRootPlatform } from "./execution-root-platform.js";
import { fixture } from "./testing/execution-controller.fixture.js";

import type { ExecutionRootAuthorizationPin } from "@meetploy/sandbox-core";

async function currentFixture() {
	const f = fixture();
	const evidence = await f.service.install(f.scope, "attempt");
	const hash = "a".repeat(64);
	const row = f.attempt();
	row.casRevision++;
	row.journal.slots["application-bootstrap"] = {
		requestHash: hash,
		idempotencyKey: "independent-bootstrap",
		state: "intent",
	};
	const pin: ExecutionRootAuthorizationPin = {
		subject: {
			...evidence.subject,
			executionAction: "bootstrap-pinned",
			expectedStageReceiptId: evidence.subject.controllerRegistrationId,
			credentialBindingHash: hash,
			credentialAuthorizationRevision: 1,
			controllerReadyEvidence: evidence,
		},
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
		controllerRegistrationRevision: 1,
	};
	const base = Date.now();
	let wall = base;
	let monotonic = 0;
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		const context = {
			backendDeploymentId: f.issuer.backendDeploymentId,
			organizationId: f.issuer.organizationId,
			projectId: f.issuer.projectId,
			trustedBackendOwnerId: f.issuer.trustedBackendOwnerId,
			backendPrincipalId: f.issuer.backendPrincipalId,
			allocationIssuerId: f.issuer.id,
			delegationHash: f.issuer.publicMetadata.delegationHash,
			keys: f.issuer.publicMetadata.keys,
		};
		const request = verifyPlatformExecutionProofRequest(
			JSON.parse(String(init?.body)),
			context,
			wall,
		);
		if (request.action !== "current-authorization") {
			throw new Error("unexpected Source action");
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
						applicationRuntimeSha256: evidence.subject.applicationRuntimeSha256,
						controllerReadyEvidenceHash: executionCanonicalHash(
							"controller-ready-evidence",
							evidence,
						),
						expectedStageReceiptId: request.subject.expectedStageReceiptId,
					},
				},
				f.secrets[2],
			),
		);
	});
	const adapter = new PrivateExecutionRootPlatform({
		store: f.options.store,
		loadSigners: f.options.loadSigners,
		transport,
		clock: () => wall,
		monotonic: () => monotonic,
	});
	return {
		adapter,
		pin,
		hash,
		base,
		transport,
		setWall: (value: number) => {
			wall = value;
		},
		setMonotonic: (value: number) => {
			monotonic = value;
		},
	};
}

describe("independent platform-only permit quarantine after clock faults", () => {
	it("wall rollback rejection permanently invalidates that permit even if the clock recovers", async () => {
		const f = await currentFixture();
		const permit = await f.adapter.authorizeTrustedOperation(f.pin, f.hash);
		permit.assertFresh();
		f.setWall(f.base - 1);
		expect(() => permit.assertFresh()).toThrow();
		f.setWall(f.base + 1);
		f.setMonotonic(1);
		expect(() => permit.assertFresh()).toThrow();
		expect(f.transport).toHaveBeenCalledTimes(1);
	});
	it("invalid monotonic observation permanently invalidates that permit", async () => {
		const f = await currentFixture();
		const permit = await f.adapter.authorizeTrustedOperation(f.pin, f.hash);
		permit.assertFresh();
		f.setMonotonic(Number.NaN);
		expect(() => permit.assertFresh()).toThrow();
		f.setMonotonic(1);
		f.setWall(f.base + 1);
		expect(() => permit.assertFresh()).toThrow();
		expect(f.transport).toHaveBeenCalledTimes(1);
	});
});

it("unrelated rejected scope bursts cannot evict an existing live permit", async () => {
	const f = await currentFixture();
	const permit = await f.adapter.authorizeTrustedOperation(f.pin, f.hash);
	permit.assertFresh();
	const attempts = Array.from({ length: 256 }, (_, index) =>
		f.adapter.authorizeTrustedOperation(
			{
				...f.pin,
				subject: { ...f.pin.subject, allocationId: `SYNTHETIC_OTHER_${index}` },
			},
			f.hash,
		),
	);
	const results = await Promise.allSettled(attempts);
	expect(results.every((result) => result.status === "rejected")).toBe(true);
	expect(() => permit.assertFresh()).not.toThrow();
	expect(f.transport).toHaveBeenCalledTimes(1);
});
