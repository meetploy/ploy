import { describe, expect, it, vi } from "vitest";

import {
	executionCanonicalHash,
	executionProofSubjectHash,
	signExecutionProofResponse,
	verifyPlatformExecutionProofRequest,
} from "@meetploy/sandbox-core";

import { PrivateExecutionRootPlatform } from "./execution-root-platform.js";
import { fixture } from "./testing/execution-controller.fixture.js";
import { syntheticRootCustody } from "./testing/root-custody.fixture.js";

import type { ExecutionRootAuthorizationPin } from "@meetploy/sandbox-core";

async function platformFixture() {
	const f = fixture();
	const evidence = await f.service.install(f.scope, "attempt");
	const hash = "a".repeat(64);
	const row = f.attempt();
	row.casRevision++;
	row.journal.slots["application-bootstrap"] = {
		requestHash: hash,
		idempotencyKey: "bootstrap",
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
	const requests: string[] = [];
	let afterProof: () => void = () => undefined;
	let wall = Date.now(),
		elapsed = 100;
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
		requests.push(request.nonce);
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
					applicationRuntimeSha256: evidence.subject.applicationRuntimeSha256,
					controllerReadyEvidenceHash: executionCanonicalHash(
						"controller-ready-evidence",
						evidence,
					),
					expectedStageReceiptId: request.subject.expectedStageReceiptId,
				},
			},
			f.secrets[2],
		);
		afterProof();
		return Response.json(response);
	});
	const options = {
		store: f.options.store,
		loadSigners: f.options.loadSigners,
		transport,
		clock: () => wall,
		monotonic: () => elapsed,
	};
	return {
		...f,
		hash,
		pin,
		evidence,
		requests,
		transport,
		options,
		adapter: new PrivateExecutionRootPlatform(options),
		afterProof: (fn: () => void) => {
			afterProof = fn;
		},
		advance: (ms: number) => {
			wall += ms;
			elapsed += ms;
		},
	};
}

describe("platform-only existing Root snapshot/current-trust composition, no commands", () => {
	it("binds actual registry/committed controller evidence to fresh signed Source and exact stage intent", async () => {
		const f = await platformFixture();
		const permit = await f.adapter.authorizeTrustedOperation(f.pin, f.hash);
		permit.assertFresh();
		expect(f.requests).toHaveLength(1);
		f.advance(249);
		permit.assertFresh();
		f.advance(1);
		expect(() => permit.assertFresh()).toThrow();
		expect(f.runtime.exec).toHaveBeenCalledTimes(1); // ONLY prior minimal-controller fixture setup.
	});
	it.each(["CAS", "registry", "parent", "evidence", "closed", "unknown"])(
		"denies current %s drift without Root dispatch",
		async (drift) => {
			const f = await platformFixture();
			if (drift === "CAS") {
				f.pin.attemptCasRevision++;
			}
			if (drift === "registry") {
				f.issuer.publicMetadata.keys[1].status = "revoked";
			}
			if (drift === "parent") {
				f.pin.subject.parentContentRevision++;
			}
			if (drift === "evidence") {
				f.pin.subject.controllerReadyEvidence.subject.rootBootId =
					"replacement";
			}
			if (drift === "closed") {
				f.allocation.status = "closed";
			}
			if (drift === "unknown") {
				f.attempt().journal.slots["application-bootstrap"]!.state = "unknown";
			}
			await expect(
				f.adapter.authorizeTrustedOperation(f.pin, f.hash),
			).rejects.toThrow();
			expect(f.runtime.exec).toHaveBeenCalledTimes(1);
		},
	);
	it("does not use snapshot signer self-attestation after current key revocation", async () => {
		const f = await platformFixture();
		f.afterProof(() => {
			f.issuer.publicMetadata.keys[1].status = "revoked";
		});
		await expect(
			f.adapter.authorizeTrustedOperation(f.pin, f.hash),
		).rejects.toThrow();
	});
	it("rereads actual CAS after the signed snapshot; no cached registry permission", async () => {
		const f = await platformFixture();
		f.afterProof(() => {
			f.attempt().casRevision++;
		});
		await expect(
			f.adapter.authorizeTrustedOperation(f.pin, f.hash),
		).rejects.toThrow();
	});
	it("charges initial persisted registration lookups to the SAME request-start250ms budget", async () => {
		const f = await platformFixture();
		const read = f.options.store.attempt;
		f.options.store.attempt = vi.fn(
			async (...args: Parameters<typeof read>) => {
				const row = await read(...args);
				f.advance(250);
				return row;
			},
		);
		await expect(
			f.adapter.authorizeTrustedOperation(f.pin, f.hash),
		).rejects.toThrow();
		expect(f.requests).toHaveLength(0);
	});
	it("lost actual-store authority after a valid row prevents snapshot/signing progress", async () => {
		const f = await platformFixture();
		const read = f.options.store.attempt;
		f.options.store.attempt = vi.fn(
			async (...args: Parameters<typeof read>) => {
				const row = await read(...args);
				f.loseLock();
				return row;
			},
		);
		await expect(
			f.adapter.authorizeTrustedOperation(f.pin, f.hash),
		).rejects.toThrow();
		expect(f.requests).toHaveLength(0);
	});
	it("a stalled initial lookup is bounded even when the store ignores cancellation", async () => {
		const f = await platformFixture();
		vi.useFakeTimers();
		try {
			f.options.store.allocation = vi.fn(
				async () => await new Promise<never>(() => undefined),
			);
			const rejected = expect(
				f.adapter.authorizeTrustedOperation(f.pin, f.hash),
			).rejects.toThrow();
			await vi.advanceTimersByTimeAsync(250);
			await rejected;
			expect(f.requests).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});
});
it("stops persisted lookups immediately when the allocation read consumes the authorization budget", async () => {
	const f = await platformFixture();
	const read = f.options.store.allocation;
	const attempt = vi.spyOn(f.options.store, "attempt").mockClear();
	const issuer = vi.spyOn(f.options.store, "issuer").mockClear();
	f.options.store.allocation = vi.fn(
		async (...args: Parameters<typeof read>) => {
			const row = await read(...args);
			f.advance(250);
			return row;
		},
	);
	await expect(
		f.adapter.authorizeTrustedOperation(f.pin, f.hash),
	).rejects.toThrow();
	expect(attempt).not.toHaveBeenCalled();
	expect(issuer).not.toHaveBeenCalled();
	expect(f.requests).toHaveLength(0);
});
it("invalidates an earlier permit when a current-authority refresh is rejected", async () => {
	const f = await platformFixture();
	const permit = await f.adapter.authorizeTrustedOperation(f.pin, f.hash);
	permit.assertFresh();
	f.issuer.publicMetadata.keys[1].status = "revoked";
	await expect(
		f.adapter.authorizeTrustedOperation(f.pin, f.hash),
	).rejects.toThrow();
	expect(() => permit.assertFresh()).toThrow();
});
it("replaces an earlier permit on a successful same-allocation refresh", async () => {
	const f = await platformFixture();
	const previous = await f.adapter.authorizeTrustedOperation(f.pin, f.hash);
	const current = await f.adapter.authorizeTrustedOperation(f.pin, f.hash);
	expect(() => previous.assertFresh()).toThrow();
	current.assertFresh();
});
it("does not invalidate another allocation's permit when an unrelated refresh fails", async () => {
	const f = await platformFixture();
	const permit = await f.adapter.authorizeTrustedOperation(f.pin, f.hash);
	const unrelated = structuredClone(f.pin);
	unrelated.subject.allocationId = "unrelated-allocation";
	await expect(
		f.adapter.authorizeTrustedOperation(unrelated, f.hash),
	).rejects.toThrow();
	permit.assertFresh();
});
it("never revives a permit after a clock-freshness failure recovers", async () => {
	const f = await platformFixture();
	const permit = await f.adapter.authorizeTrustedOperation(f.pin, f.hash);
	f.advance(-1);
	expect(() => permit.assertFresh()).toThrow();
	f.advance(1);
	expect(() => permit.assertFresh()).toThrow();
});

it.each(["observing", "unknown"] as const)(
	"an own Root stage never bypasses independent transport %s custody",
	async (state) => {
		const f = await platformFixture();
		f.attempt().journal.rootTransport = {
			...syntheticRootCustody(f.allocation, f.attempt(), f.options.clock()),
			state,
		};
		await expect(
			f.adapter.authorizeTrustedOperation(f.pin, f.hash),
		).rejects.toThrow();
		expect(f.transport).not.toHaveBeenCalled();
	},
);
