import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it, vi, afterEach } from "vitest";

import { executionCanonicalHash } from "./execution-authority.js";
import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	trustedExecutionIssuerSchema,
} from "./execution-ledger.js";
import {
	signControllerReadyEvidence,
	signExecutionProofResponse,
	verifyPlatformExecutionProofRequest,
} from "./execution-proof-auth.js";
import {
	executionProofSubjectHash,
	initialAdmissionSubjectSchema,
} from "./execution-proof-contract.js";
import { ExecutionRootAuthorizationGate } from "./execution-root-authorization.js";
import { issueExecutionRootSnapshot } from "./execution-root-snapshot-service.js";
import { syntheticRootCustody } from "./testing/execution-root-custody.fixture.js";

import type { ExecutionLedgerStore } from "./execution-ledger.js";
import type {
	ExecutionRootAuthorizationPin,
	ExecutionRootSnapshotRequest,
} from "./execution-root-authorization.js";

afterEach(() => vi.restoreAllMocks());

function fixture() {
	// Synthetic signed Source/ledger tests must not benchmark host scheduler load.
	// Real/adversarial request-start freshness is covered by the Root gate suite.
	vi.spyOn(performance, "now").mockReturnValue(100);
	const hash = "a".repeat(64);
	const keys = (
		["platform-request", "controller-evidence", "backend-response"] as const
	).map((role) => {
		const pair = generateKeyPairSync("ed25519");
		return {
			privateKey: pair.privateKey
				.export({ type: "pkcs8", format: "pem" })
				.toString(),
			record: {
				issuerId: role === "backend-response" ? "source" : "platform",
				issuerRevision: 1,
				keyId: role,
				keyRevision: 1,
				registryRevision: 1,
				role,
				publicKey: pair.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
				backendDeploymentId: "deployment",
				organizationId: "organization",
				projectId: "project",
				delegationHash: hash,
				status: "active" as const,
			},
		};
	});
	const [requestKey, evidenceKey, sourceKey] = keys;
	const issuer = trustedExecutionIssuerSchema.parse({
		id: "source",
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		backendPrincipalId: "backend",
		backendDeploymentId: "deployment",
		issuerRevision: 1,
		keyRevision: 1,
		publicKey: sourceKey.record.publicKey,
		certifiedResourceOwnerScopeHash: hash,
		status: "active",
		publicMetadata: {
			schemaVersion: 2,
			backendOrigin: "https://owned-source.invalid",
			delegationHash: hash,
			keys: keys.map((key) => key.record),
			requestKeyId: "platform-request",
			requestPrivateKeyRef: "server-only",
		},
	});
	const subject = {
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		backendPrincipalId: "backend",
		allocationIssuerId: "source",
		allocationId: "allocation",
		tenantId: "tenant",
		taskOwnerId: "owner",
		repositoryAuthorizationId: "repository",
		taskId: "task",
		conversationId: "conversation",
		attemptId: "attempt",
		epoch: 1,
		bootId: "runner-boot",
		assignedScopeHash: hash,
		physicalSandboxId: "_ploy:private-execution:v2:physical",
		reservationIntentHash: hash,
		parentContentHash: hash,
		parentContentRevision: 1,
		executionExpiresAt: 100000,
		applicationRuntimeSha256: hash,
		controllerInstanceId: "controller",
		rootBootId: "root-boot",
		controllerRegistrationId: "registration",
	};
	const evidence = signControllerReadyEvidence(
		{
			version: 2,
			authorityClass: "platform-controller-evidence",
			platformIssuerId: "platform",
			keyId: "controller-evidence",
			keyRevision: 1,
			registryRevision: 1,
			backendDeploymentId: "deployment",
			purpose: "execution-recovery",
			audience: "phantom:controller-evidence:deployment:v2",
			observedAt: 900,
			kind: "controller-ready",
			subject,
			platformControllerSha256: hash,
			registrationRevision: 1,
			allocationReceiptId: "create-receipt",
			providerObservationReceiptId: "observation",
			challengeHash: hash,
		},
		evidenceKey.privateKey,
	);
	const source = initialAdmissionSubjectSchema.strip().parse({
		...subject,
		contentHash: hash,
		reservationId: "reservation",
		originalAdmissionReceiptId: "first",
		originalDeadlineReceiptId: "deadline",
		originalFundingReceiptId: "funding",
	});
	const allocation = executionAllocationRecordSchema.parse({
		id: "allocation",
		issuerId: "source",
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		taskOwnerId: "owner",
		tenantId: "tenant",
		taskId: "task",
		logicalSandboxId: "logical",
		issuerRevisionAtAdmission: 1,
		issuerKeyRevisionAtAdmission: 1,
		parentContentHash: hash,
		parentContentRevision: 1,
		binding: {
			schemaVersion: 2,
			initial: source,
			logicalSandboxId: "logical",
			issuerRevisionAtAdmission: 1,
			issuerKeyRevisionAtAdmission: 1,
		},
		originalExecutionExpiresAt: 100000,
		currentAttemptId: "attempt",
		casRevision: 1,
		status: "held",
	});
	const attempt = executionAttemptRecordSchema.parse({
		id: "attempt",
		allocationId: "allocation",
		organizationId: "organization",
		projectId: "project",
		sandboxId: "sandbox-row",
		physicalSandboxId: subject.physicalSandboxId,
		epoch: 1,
		bootId: "runner-boot",
		assignedScopeHash: hash,
		requestHash: hash,
		idempotencyKey: "first",
		provider: "owned-fixture",
		providerHandle: "actual-handle",
		active: true,
		casRevision: 2,
		status: "controller-ready",
		binding: {
			schemaVersion: 2,
			source,
			physicalSandboxId: subject.physicalSandboxId,
			assignedScopeHash: hash,
			platformControllerSha256: hash,
		},
		journal: {
			schemaVersion: 2,
			chunks: [],
			slots: {
				create: {
					requestHash: hash,
					idempotencyKey: "create",
					state: "committed",
					receiptId: "create-receipt",
					completedAt: 800,
				},
				"application-bootstrap": {
					requestHash: hash,
					idempotencyKey: "bootstrap",
					state: "intent",
				},
				"controller-install": {
					requestHash: hash,
					idempotencyKey: "install",
					state: "committed",
					receiptId: "registration",
					completedAt: 900,
					evidenceHash: executionCanonicalHash(
						"controller-ready-evidence",
						evidence,
					),
				},
			},
		},
	});
	const pin: ExecutionRootAuthorizationPin = {
		subject: {
			...subject,
			executionAction: "bootstrap-pinned",
			expectedStageReceiptId: "registration",
			credentialBindingHash: hash,
			credentialAuthorizationRevision: 1,
			controllerReadyEvidence: evidence,
		},
		issuerId: "source",
		issuerRevision: 1,
		keyRevision: 1,
		revocationRevision: 1,
		allocationCasRevision: 1,
		attemptCasRevision: 2,
		ownerRevision: 1,
		repositoryAuthorizationRevision: 1,
		controllerRegistrationRevision: 1,
		configurationPolicyRevision: 1,
		policyPublicationHash: hash,
	};
	const scope = {
		organizationId: "organization",
		projectId: "project",
		allocationId: "allocation",
	};
	const writes = vi.fn(async () => {
		throw new Error("unexpected write");
	});
	const store: ExecutionLedgerStore = {
		issuer: vi.fn(async () => structuredClone(issuer)),
		allocation: vi.fn(async () => structuredClone(allocation)),
		attempt: vi.fn(async () => structuredClone(attempt)),
		withAllocationLock: async (actual, run) => {
			expect(actual).toEqual(scope);
			return await run();
		},
		reserveInitial: writes,
		reserveNext: writes,
		updateAttempt: writes,
	};
	const trust = () => ({
		backendDeploymentId: issuer.backendDeploymentId,
		organizationId: issuer.organizationId,
		projectId: issuer.projectId,
		trustedBackendOwnerId: issuer.trustedBackendOwnerId,
		backendPrincipalId: issuer.backendPrincipalId,
		allocationIssuerId: issuer.id,
		delegationHash: issuer.publicMetadata.delegationHash,
		keys: issuer.publicMetadata.keys,
	});
	const sourceRequests: { nonce: string }[] = [];
	const facts = {
		ownerRevision: 1,
		repositoryAuthorizationRevision: 1,
		credentialAuthorizationRevision: 1,
		configurationPolicyRevision: 1,
		credentialBindingHash: hash,
		policyPublicationHash: hash,
		applicationRuntimeSha256: hash,
		current: true as const,
		controllerReadyEvidenceHash: executionCanonicalHash(
			"controller-ready-evidence",
			evidence,
		),
		expectedStageReceiptId: "registration",
	};
	let afterSource: () => void = () => undefined;
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		const request = verifyPlatformExecutionProofRequest(
			JSON.parse(String(init?.body)),
			trust(),
			1000,
		);
		expect(request.action).toBe("current-authorization");
		sourceRequests.push(request);
		const response = signExecutionProofResponse(
			{
				version: 2,
				authorityClass: "backend-proof-response",
				issuerId: "source",
				issuerRevision: 1,
				keyId: "backend-response",
				keyRevision: 1,
				registryRevision: 1,
				backendDeploymentId: "deployment",
				purpose: "execution-recovery",
				audience: request.audience,
				nonce: request.nonce,
				requestHash: request.requestHash,
				subjectHash: executionProofSubjectHash(request),
				issuedAt: 1000,
				expiresAt: request.expiresAt,
				action: "current-authorization",
				subject: request.subject,
				proof: facts,
			},
			sourceKey.privateKey,
		);
		afterSource();
		return Response.json(response);
	});
	const options = {
		store,
		clock: () => 1000,
		transport,
		loadSigners: async () => ({
			request: {
				issuerId: "platform",
				keyId: "platform-request",
				keyRevision: 1,
				registryRevision: 1,
				privateKey: requestKey.privateKey,
			},
			snapshot: {
				issuerId: "platform",
				keyId: "controller-evidence",
				keyRevision: 1,
				registryRevision: 1,
				privateKey: evidenceKey.privateKey,
			},
		}),
	};
	const request = (): ExecutionRootSnapshotRequest => ({
		version: 2,
		purpose: "execution-recovery",
		audience: "ploy:execution-control:v1",
		pin,
		controlRequestHash: hash,
		nonce: "n".repeat(43),
		issuedAt: 1000,
		expiresAt: 1250,
	});
	const gate = () =>
		new ExecutionRootAuthorizationGate({
			trustedKey: evidenceKey.record,
			installedController: evidence,
			clock: () => 1000,
			readCurrentKey: async () => issuer.publicMetadata.keys[1],
			requestSnapshot: async (actual) =>
				await issueExecutionRootSnapshot(actual, options),
		});
	attempt.journal.controllerReadyEvidence = evidence;
	return {
		pin,
		issuer,
		allocation,
		attempt,
		options,
		request,
		transport,
		writes,
		gate,
		sourceRequests,
		facts,
		setAfterSource: (callback: () => void) => {
			afterSource = callback;
		},
	};
}

describe("actual private Root snapshot service (synthetic Source, no provider)", () => {
	it("uses current committed ledger + signed Source proof, forwards fresh Root nonce, and performs NO writes", async () => {
		const f = fixture();
		const permit = await f.gate().authorize(f.pin, "a".repeat(64));
		permit.assertFresh();
		expect(f.transport).toHaveBeenCalledTimes(1);
		expect(f.sourceRequests[0].nonce).toHaveLength(43);
		expect(f.writes).not.toHaveBeenCalled();
		const snapshot = await issueExecutionRootSnapshot(f.request(), f.options);
		expect(snapshot.request.nonce).toBe(f.sourceRequests[1].nonce);
		expect(snapshot.credentialCurrent).toBe(true);
		expect(f.writes).not.toHaveBeenCalled();
	});
	it.each([
		"missing-handle",
		"unknown",
		"uncommitted-install",
		"changed-evidence",
		"wrong-cas",
		"held",
		"expired",
		"wrong-stage",
	])("denies %s BEFORE Source access", async (mode) => {
		const f = fixture();
		if (mode === "missing-handle") {
			f.attempt.providerHandle = null;
		}
		if (mode === "unknown") {
			f.attempt.status = "unknown";
		}
		if (mode === "uncommitted-install") {
			f.attempt.journal.slots["controller-install"]!.state = "unknown";
		}
		if (mode === "changed-evidence") {
			f.attempt.journal.slots["controller-install"]!.evidenceHash = "b".repeat(
				64,
			);
		}
		if (mode === "wrong-cas") {
			f.pin.attemptCasRevision++;
		}
		if (mode === "held") {
			f.allocation.status = "held";
			delete f.attempt.journal.slots["application-bootstrap"];
		}
		if (mode === "expired") {
			f.options.clock = () => 100000;
		}
		if (mode === "wrong-stage") {
			f.pin.subject.expectedStageReceiptId = "other";
		}
		await expect(
			issueExecutionRootSnapshot(f.request(), f.options),
		).rejects.toThrow();
		expect(f.transport).not.toHaveBeenCalled();
		expect(f.writes).not.toHaveBeenCalled();
	});
	it.each([
		"ownerRevision",
		"repositoryAuthorizationRevision",
		"configurationPolicyRevision",
		"credentialAuthorizationRevision",
	])("denies changed Source %s even with a valid signature", async (field) => {
		const f = fixture();
		f.facts[
			field as keyof Pick<
				typeof f.facts,
				| "ownerRevision"
				| "repositoryAuthorizationRevision"
				| "configurationPolicyRevision"
				| "credentialAuthorizationRevision"
			>
		]++;
		await expect(
			issueExecutionRootSnapshot(f.request(), f.options),
		).rejects.toThrow();
		expect(f.transport).toHaveBeenCalledTimes(1);
	});
	it.each([
		"policyPublicationHash",
		"credentialBindingHash",
		"applicationRuntimeSha256",
	])("denies changed Source %s", async (field) => {
		const f = fixture();
		f.facts[
			field as
				| "policyPublicationHash"
				| "credentialBindingHash"
				| "applicationRuntimeSha256"
		] = "b".repeat(64);
		await expect(
			issueExecutionRootSnapshot(f.request(), f.options),
		).rejects.toThrow();
	});
	it("rereads Source key/issuer state and physical CAS after the signed upstream roundtrip", async () => {
		for (const mode of ["key", "issuer", "cas", "hold"]) {
			const f = fixture();
			f.setAfterSource(() => {
				if (mode === "key") {
					f.issuer.publicMetadata.keys[2].status = "revoked";
				}
				if (mode === "issuer") {
					f.issuer.status = "revoked";
				}
				if (mode === "cas") {
					f.attempt.casRevision++;
				}
				if (mode === "hold") {
					f.attempt.status = "unknown";
				}
			});
			await expect(
				issueExecutionRootSnapshot(f.request(), f.options),
			).rejects.toThrow();
		}
	});
	it("permits only the exact own known intent, never committed/unknown/replayed or another-stage intent", async () => {
		const f = fixture();
		f.attempt.journal.slots["application-bootstrap"] = {
			requestHash: "a".repeat(64),
			idempotencyKey: "bootstrap",
			state: "intent",
		};
		f.allocation.status = "held";
		await expect(
			issueExecutionRootSnapshot(f.request(), f.options),
		).resolves.toMatchObject({ current: true });
		for (const mutation of [
			() => {
				f.attempt.journal.slots["application-bootstrap"]!.state = "unknown";
			},
			() => {
				f.attempt.journal.slots["application-bootstrap"]!.state = "committed";
			},
			() => {
				f.attempt.journal.slots["application-bootstrap"]!.state = "intent";
				f.attempt.journal.slots["application-bootstrap"]!.requestHash =
					"b".repeat(64);
			},
		]) {
			mutation();
			await expect(
				issueExecutionRootSnapshot(f.request(), f.options),
			).rejects.toThrow();
		}
	});
	it("does not cache a valid Source proof after a subsequent transport outage", async () => {
		const f = fixture();
		await issueExecutionRootSnapshot(f.request(), f.options);
		f.transport.mockRejectedValueOnce(new Error("offline"));
		await expect(
			issueExecutionRootSnapshot(f.request(), f.options),
		).rejects.toThrow();
		expect(f.transport).toHaveBeenCalledTimes(2);
	});
});

it("denies missing mutation intent before Root effect authorization", async () => {
	const f = fixture();
	delete f.attempt.journal.slots["application-bootstrap"];
	await expect(
		issueExecutionRootSnapshot(f.request(), f.options),
	).rejects.toThrow();
	expect(f.transport).not.toHaveBeenCalled();
});

it("keeps transfer-chunk unavailable until its bounded effect commitment is wired", async () => {
	const f = fixture();
	f.pin.subject.executionAction = "transfer-chunk";
	f.attempt.status = "restoring";
	f.attempt.journal.slots.manifest = {
		requestHash: "a".repeat(64),
		idempotencyKey: "manifest",
		state: "committed",
		receiptId: "manifest-receipt",
		completedAt: 900,
	};
	f.pin.subject.expectedStageReceiptId = "manifest-receipt";
	delete f.attempt.journal.slots["application-bootstrap"];
	await expect(
		issueExecutionRootSnapshot(f.request(), f.options),
	).rejects.toThrow();
	expect(f.transport).not.toHaveBeenCalled();
});

it.each(["observing", "unknown"] as const)(
	"an own stage intent never bypasses independent Root custody %s hold",
	async (state) => {
		const f = fixture();
		f.attempt.journal.rootTransport = {
			...syntheticRootCustody(f.allocation, f.attempt, 1000),
			state,
		};
		f.allocation.status = "held";
		f.attempt.journal.slots["application-bootstrap"] = {
			state: "intent",
			requestHash: f.request().controlRequestHash,
			idempotencyKey: "PUBLIC-own-stage",
		};
		await expect(
			issueExecutionRootSnapshot(f.request(), f.options),
		).rejects.toThrow();
		expect(f.transport).not.toHaveBeenCalled();
		expect(f.writes).not.toHaveBeenCalled();
	},
);
