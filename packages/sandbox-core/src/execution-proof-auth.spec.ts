import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import { executionCanonicalHash } from "./execution-authority.js";
import {
	signExecutionProofRequest,
	signControllerReadyEvidence,
	verifyPlatformExecutionProofRequest,
	signExecutionProofResponse,
	verifyExecutionProofResponse,
	signControllerLoadEvidence,
	signExecutionReadyPublication,
	verifyExecutionReadyPublication,
	signExecutionReadyPublicationResponse,
} from "./execution-proof-auth.js";
import { ExecutionProofClient } from "./execution-proof-client.js";
import {
	executionProofSubjectHash,
	executionReadyPublicationContentHash,
} from "./execution-proof-contract.js";

const hash = "a".repeat(64);
function fixture() {
	const roles = [
		"platform-request",
		"controller-evidence",
		"operator-policy",
		"backend-response",
	] as const;
	const pairs = roles.map((role) => {
		const pair = generateKeyPairSync("ed25519");
		return {
			role,
			privateKey: pair.privateKey
				.export({ type: "pkcs8", format: "pem" })
				.toString(),
			record: {
				issuerId: role === "backend-response" ? "backend-issuer" : "platform",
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
	const context = {
		backendDeploymentId: "deployment",
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "backend-operator",
		backendPrincipalId: "backend-service",
		allocationIssuerId: "backend-issuer",
		delegationHash: hash,
		keys: pairs.map((pair) => pair.record),
	};
	const actor = {
		organizationId: context.organizationId,
		projectId: context.projectId,
		trustedBackendOwnerId: context.trustedBackendOwnerId,
		backendPrincipalId: context.backendPrincipalId,
		allocationIssuerId: context.allocationIssuerId,
		allocationId: "allocation",
		tenantId: "tenant",
		taskOwnerId: "actual-owner",
		repositoryAuthorizationId: "repository-grant",
		taskId: "task",
		conversationId: "conversation",
		attemptId: "attempt",
		epoch: 1,
		bootId: "runner-boot",
	};
	const header = {
		version: 2,
		authorityClass: "platform-proof-request",
		platformIssuerId: "platform",
		keyId: "platform-request",
		keyRevision: 1,
		registryRevision: 1,
		backendDeploymentId: "deployment",
		purpose: "execution-recovery",
		audience: "phantom:authority:deployment:v2",
		nonce: "n".repeat(43),
		issuedAt: 1000,
		expiresAt: 31000,
	};
	const initial = {
		...header,
		action: "initial-admission",
		subject: {
			...actor,
			reservationIntentHash: hash,
			parentContentHash: hash,
			parentContentRevision: 1,
			executionExpiresAt: 100000,
			contentHash: hash,
			applicationRuntimeSha256: hash,
			conversationId: "conversation",
			originalAdmissionReceiptId: "admission",
			originalDeadlineReceiptId: "deadline",
			originalFundingReceiptId: "funding",
			reservationId: "reservation",
		},
	};
	const assigned = {
		...actor,
		assignedScopeHash: hash,
		physicalSandboxId: "physical-attempt",
		applicationRuntimeSha256: hash,
		reservationIntentHash: hash,
		parentContentHash: hash,
		parentContentRevision: 1,
		executionExpiresAt: 100000,
		controllerInstanceId: "controller",
		rootBootId: "root-boot",
		controllerRegistrationId: "registration",
	};
	const requestKey = pairs[0].privateKey;
	const evidenceKey = pairs[1].privateKey;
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
			observedAt: 1000,
			kind: "controller-ready",
			subject: assigned,
			platformControllerSha256: hash,
			registrationRevision: 1,
			allocationReceiptId: "allocation-receipt",
			providerObservationReceiptId: "provider-observation",
			challengeHash: hash,
		},
		evidenceKey,
	);
	const current = {
		...header,
		action: "current-authorization",
		subject: {
			...assigned,
			executionAction: "bootstrap-pinned",
			expectedStageReceiptId: "controller-ready-receipt",
			credentialBindingHash: hash,
			credentialAuthorizationRevision: 1,
			controllerReadyEvidence: evidence,
		},
	};
	return {
		pairs,
		context,
		initial,
		current,
		requestKey,
		evidenceKey,
		evidence,
	};
}

describe("private execution proof authentication", () => {
	it("verifies real request key and distinct signed controller provenance", () => {
		const f = fixture();
		expect(
			verifyPlatformExecutionProofRequest(
				signExecutionProofRequest(f.initial, f.requestKey),
				f.context,
				1001,
			).action,
		).toBe("initial-admission");
		expect(
			verifyPlatformExecutionProofRequest(
				signExecutionProofRequest(f.current, f.requestKey),
				f.context,
				1001,
			).action,
		).toBe("current-authorization");
	});
	it.each(["purpose", "audience", "nonce", "requestHash"])(
		"rejects changed signed %s",
		(field) => {
			const f = fixture();
			const request = signExecutionProofRequest(f.initial, f.requestKey);
			expect(() =>
				verifyPlatformExecutionProofRequest(
					{ ...request, [field]: "changed" },
					f.context,
					1001,
				),
			).toThrow();
		},
	);
	it("denies stale/revoked signing authority without reusing the admission key revision", () => {
		const f = fixture();
		const request = signExecutionProofRequest(f.initial, f.requestKey);
		const revoked = {
			...f.context,
			keys: f.context.keys.map((key) =>
				key.role === "platform-request"
					? { ...key, status: "revoked" as const }
					: key,
			),
		};
		expect(() =>
			verifyPlatformExecutionProofRequest(request, revoked, 1001),
		).toThrow();
		const rotated = {
			...f.context,
			keys: f.context.keys.map((key) =>
				key.role === "platform-request" ? { ...key, keyRevision: 2 } : key,
			),
		};
		expect(() =>
			verifyPlatformExecutionProofRequest(request, rotated, 1001),
		).toThrow();
	});
	it("cannot use the same public key for REQUEST and CONTROLLER-EVIDENCE roles", () => {
		const f = fixture();
		const keys = f.context.keys.map((key) =>
			key.role === "controller-evidence"
				? { ...key, publicKey: f.context.keys[0].publicKey }
				: key,
		);
		expect(() =>
			verifyPlatformExecutionProofRequest(
				signExecutionProofRequest(f.initial, f.requestKey),
				{ ...f.context, keys },
				1001,
			),
		).toThrow();
	});
	it("does not authenticate caller-echoed or old controller identities", () => {
		const f = fixture();
		for (const patch of [
			{ rootBootId: "old-boot" },
			{ controllerInstanceId: "old-controller" },
			{ physicalSandboxId: "other-physical" },
		]) {
			const request = signExecutionProofRequest(
				{ ...f.current, subject: { ...f.current.subject, ...patch } },
				f.requestKey,
			);
			expect(() =>
				verifyPlatformExecutionProofRequest(request, f.context, 1001),
			).toThrow();
		}
	});
	it("does not renew an original deadline through a longer request lifetime", () => {
		const f = fixture();
		const request = signExecutionProofRequest(
			{ ...f.initial, issuedAt: 99990, expiresAt: 100010 },
			f.requestKey,
		);
		expect(() =>
			verifyPlatformExecutionProofRequest(request, f.context, 99991),
		).toThrow();
	});
	it("rejects expired requests and malformed JSON before source reads", () => {
		const f = fixture();
		const request = signExecutionProofRequest(f.initial, f.requestKey);
		expect(() =>
			verifyPlatformExecutionProofRequest(request, f.context, 31000),
		).toThrow();
		expect(() =>
			verifyPlatformExecutionProofRequest(
				'{"purpose":"terminal","purpose":"execution-recovery"}',
				f.context,
				1001,
			),
		).toThrow();
	});
});
function authorizationFacts() {
	return {
		ownerRevision: 1,
		repositoryAuthorizationRevision: 1,
		credentialAuthorizationRevision: 1,
		configurationPolicyRevision: 1,
		credentialBindingHash: hash,
		policyPublicationHash: hash,
		applicationRuntimeSha256: hash,
		current: true,
	};
}
function backendReply(
	f: ReturnType<typeof fixture>,
	request: ReturnType<typeof signExecutionProofRequest>,
	proof: unknown,
	issuedAt = 1001,
) {
	return signExecutionProofResponse(
		{
			version: 2,
			authorityClass: "backend-proof-response",
			issuerId: "backend-issuer",
			issuerRevision: 1,
			keyId: "backend-response",
			keyRevision: 1,
			registryRevision: 1,
			backendDeploymentId: "deployment",
			purpose: "execution-recovery",
			action: request.action,
			audience: request.audience,
			nonce: request.nonce,
			requestHash: request.requestHash,
			subjectHash: executionProofSubjectHash(request),
			subject: request.subject,
			issuedAt,
			expiresAt: request.expiresAt,
			proof,
		},
		f.pairs[3].privateKey,
	);
}
describe("backend response scope and historical-read semantics", () => {
	it("binds real signed admission facts to the exact request, budget and immutable deadline", () => {
		const f = fixture();
		const request = signExecutionProofRequest(f.initial, f.requestKey);
		const proof = {
			...authorizationFacts(),
			admissionReceiptId: "admission",
			reservationId: "reservation",
			originalExecutionExpiresAt: 100000,
			parentContentHash: hash,
			parentContentRevision: 1,
			funding: {
				kind: "initial",
				heldSandbox: true,
				heldTurn: true,
				dailyTurnDebit: 1,
				sandboxReservationId: "reservation",
				turnReservationId: "first-turn",
				policyReceiptId: "funding",
			},
		};
		const response = backendReply(f, request, proof);
		expect(
			verifyExecutionProofResponse(response, request, f.context, 1002).action,
		).toBe("initial-admission");
		const wrongBudget = backendReply(f, request, {
			...proof,
			reservationId: "other-reservation",
		});
		expect(() =>
			verifyExecutionProofResponse(wrongBudget, request, f.context, 1002),
		).toThrow();
		const changedDeadline = backendReply(f, request, {
			...proof,
			originalExecutionExpiresAt: 100001,
		});
		expect(() =>
			verifyExecutionProofResponse(changedDeadline, request, f.context, 1002),
		).toThrow();
		const wrongRuntime = backendReply(f, request, {
			...proof,
			applicationRuntimeSha256: "b".repeat(64),
		});
		expect(() =>
			verifyExecutionProofResponse(wrongRuntime, request, f.context, 1002),
		).toThrow();
	});
	it("allows only historical load-ready reads after the original execution deadline", () => {
		const f = fixture();
		const request = signExecutionProofRequest(
			{
				...f.initial,
				action: "load-ready",
				issuedAt: 200000,
				expiresAt: 230000,
				subject: {
					...f.evidence.subject,
					expectedStageReceiptId: "durable-ready",
					savedSessionIdHash: hash,
					readyPublicationReceiptId: "publication",
					controllerLoadEvidenceHash: hash,
					controllerReadyEvidence: f.evidence,
				},
			},
			f.requestKey,
		);
		expect(
			verifyPlatformExecutionProofRequest(request, f.context, 200001).action,
		).toBe("load-ready");
		const response = backendReply(
			f,
			request,
			{
				...authorizationFacts(),
				readyPublicationReceiptId: "publication",
				controllerReadyEvidenceHash: executionCanonicalHash(
					"controller-ready-evidence",
					f.evidence,
				),
				controllerLoadEvidenceHash: hash,
				savedSessionIdHash: hash,
				runnerClaimHash: hash,
				orderedProducerAckHash: hash,
				durableRecoveryReceiptHash: hash,
				recoveryReadyAckHash: hash,
				readyAt: 2000,
			},
			200001,
		);
		expect(
			verifyExecutionProofResponse(response, request, f.context, 200002).action,
		).toBe("load-ready");
		const execution = signExecutionProofRequest(
			{ ...f.current, issuedAt: 200000, expiresAt: 230000 },
			f.requestKey,
		);
		expect(() =>
			verifyPlatformExecutionProofRequest(execution, f.context, 200001),
		).toThrow();
	});
});
function publicationSubject(f: ReturnType<typeof fixture>) {
	const {
		signature: _signature,
		kind: _kind,
		subject: _subject,
		platformControllerSha256: _controllerHash,
		registrationRevision: _registrationRevision,
		allocationReceiptId: _allocationReceipt,
		providerObservationReceiptId: _observation,
		challengeHash: _challenge,
		...header
	} = f.evidence;
	const controllerLoadEvidence = signControllerLoadEvidence(
		{
			...header,
			kind: "controller-load",
			subject: f.evidence.subject,
			controllerReadyEvidenceHash: executionCanonicalHash(
				"controller-ready-evidence",
				f.evidence,
			),
			expectedStageReceiptId: "raw-ready",
			applicationRuntimeSha256: hash,
			savedSessionIdHash: hash,
			runnerClaimHash: hash,
			orderedProducerAckHash: hash,
			durableRecoveryReceiptHash: hash,
			recoveryReadyAckHash: hash,
			controllerStateReceiptHash: hash,
			loadedSessionIdHash: hash,
			observedProducerSeq: 1,
			observedAckedProducerSeq: 1,
			sourceAcceptedProducerSeq: 1,
			orderedFlushReceiptHash: hash,
		},
		f.evidenceKey,
	);
	const subject = {
		...f.evidence.subject,
		publicationId: "publication",
		publicationContentHash: "0".repeat(64),
		controllerReadyEvidence: f.evidence,
		controllerLoadEvidence,
		savedSessionIdHash: hash,
		committedRecoveryReceiptId: "resume",
	};
	subject.publicationContentHash = executionReadyPublicationContentHash({
		subject,
	});
	return subject;
}
function initialProof() {
	return {
		...authorizationFacts(),
		admissionReceiptId: "admission",
		reservationId: "reservation",
		originalExecutionExpiresAt: 100000,
		parentContentHash: hash,
		parentContentRevision: 1,
		funding: {
			kind: "initial",
			heldSandbox: true,
			heldTurn: true,
			dailyTurnDebit: 1,
			sandboxReservationId: "reservation",
			turnReservationId: "first-turn",
			policyReceiptId: "funding",
		},
	};
}
async function actualSignedTransport() {
	const f = fixture();
	let calls = 0;
	let reads = 0;
	const client = new ExecutionProofClient({
		origin: "https://private-backend.invalid",
		clock: () => 1000,
		readCurrentTrust: async () => {
			reads++;
			return f.context;
		},
		requestSigner: {
			issuerId: "platform",
			keyId: "platform-request",
			keyRevision: 1,
			registryRevision: 1,
			privateKey: f.requestKey,
		},
		transport: async (url, init) => {
			calls++;
			expect(String(url)).toBe(
				"https://private-backend.invalid/internal/authority/v2/proof",
			);
			expect(init?.redirect).toBe("manual");
			const request = verifyPlatformExecutionProofRequest(
				String(init?.body),
				f.context,
				1000,
			);
			return Response.json(backendReply(f, request, initialProof(), 1000));
		},
	});
	expect(
		(await client.request("initial-admission", f.initial.subject)).action,
	).toBe("initial-admission");
	expect(calls).toBe(1);
	expect(reads).toBe(2);
}
async function trustChangesAcrossAwait() {
	const f = fixture();
	let reads = 0;
	const client = new ExecutionProofClient({
		origin: "https://private-backend.invalid",
		clock: () => 1000,
		readCurrentTrust: async () => {
			reads++;
			return reads === 1
				? f.context
				: {
						...f.context,
						keys: f.context.keys.map((key) =>
							key.role === "backend-response"
								? { ...key, status: "revoked" as const }
								: key,
						),
					};
		},
		requestSigner: {
			issuerId: "platform",
			keyId: "platform-request",
			keyRevision: 1,
			registryRevision: 1,
			privateKey: f.requestKey,
		},
		transport: async (_url, init) =>
			Response.json(
				backendReply(
					f,
					verifyPlatformExecutionProofRequest(
						String(init?.body),
						f.context,
						1000,
					),
					initialProof(),
					1000,
				),
			),
	});
	await expect(
		client.request("initial-admission", f.initial.subject),
	).rejects.toThrow();
}
async function publicationLostAckNeverRetries() {
	const f = fixture();
	let calls = 0;
	const client = new ExecutionProofClient({
		origin: "https://private-backend.invalid",
		clock: () => 1000,
		readCurrentTrust: async () => f.context,
		requestSigner: {
			issuerId: "platform",
			keyId: "platform-request",
			keyRevision: 1,
			registryRevision: 1,
			privateKey: f.requestKey,
		},
		transport: async () => {
			calls++;
			throw new Error("lost acknowledgement");
		},
	});
	await expect(client.publishReady(publicationSubject(f))).rejects.toThrow(
		"EXECUTION_PUBLICATION_UNCERTAIN",
	);
	expect(calls).toBe(1);
}
function publicationRequiresIndependentEvidence() {
	const f = fixture();
	const subject = publicationSubject(f);
	const request = signExecutionReadyPublication(
		{ ...f.initial, action: "publish-ready", subject },
		f.requestKey,
	);
	expect(verifyExecutionReadyPublication(request, f.context, 1001).action).toBe(
		"publish-ready",
	);
	const changed = {
		...subject,
		controllerLoadEvidence: {
			...subject.controllerLoadEvidence,
			observedProducerSeq: 0,
			observedAckedProducerSeq: 0,
			sourceAcceptedProducerSeq: 0,
		},
	};
	expect(() =>
		signExecutionReadyPublication(
			{ ...f.initial, action: "publish-ready", subject: changed },
			f.requestKey,
		),
	).toThrow();
}
describe("actual backend signed proof transport", () => {
	it(
		"uses fixed private URL/signatures and rereads current trust after transport",
		actualSignedTransport,
	);
	it("rejects authorization revoked during the await", trustChangesAcrossAwait);
	it(
		"never retries a potentially accepted ready publication after lost ACK",
		publicationLostAckNeverRetries,
	);
	it(
		"requires independently signed positive producer/controller evidence before publication",
		publicationRequiresIndependentEvidence,
	);
});
async function publicationSignedReceipt() {
	const f = fixture();
	let calls = 0;
	const client = new ExecutionProofClient({
		origin: "https://private-backend.invalid",
		clock: () => 1000,
		readCurrentTrust: async () => f.context,
		requestSigner: {
			issuerId: "platform",
			keyId: "platform-request",
			keyRevision: 1,
			registryRevision: 1,
			privateKey: f.requestKey,
		},
		transport: async (url, init) => {
			calls++;
			expect(String(url)).toBe(
				"https://private-backend.invalid/internal/authority/v2/ready-publication",
			);
			expect(String(init?.body)).not.toContain("PRIVATE KEY");
			const request = verifyExecutionReadyPublication(
				String(init?.body),
				f.context,
				1000,
			);
			return Response.json(
				signExecutionReadyPublicationResponse(
					{
						version: 2,
						authorityClass: "backend-proof-response",
						issuerId: "backend-issuer",
						issuerRevision: 1,
						keyId: "backend-response",
						keyRevision: 1,
						registryRevision: 1,
						backendDeploymentId: "deployment",
						purpose: "execution-recovery",
						action: "publish-ready",
						audience: request.audience,
						nonce: request.nonce,
						requestHash: request.requestHash,
						subjectHash: executionProofSubjectHash(request),
						issuedAt: 1000,
						expiresAt: request.expiresAt,
						publicationId: request.subject.publicationId,
						publicationContentHash: request.subject.publicationContentHash,
						readyPublicationReceiptId: request.subject.publicationId,
						controllerReadyEvidenceHash: executionCanonicalHash(
							"controller-ready-evidence",
							request.subject.controllerReadyEvidence,
						),
						controllerLoadEvidenceHash: executionCanonicalHash(
							"controller-load-evidence",
							request.subject.controllerLoadEvidence,
						),
						savedSessionIdHash: hash,
						recoveryReadyAckHash: hash,
						readyEventSeq: 1,
						committedAt: 1000,
						disposition: "new",
					},
					f.pairs[3].privateKey,
				),
			);
		},
	});
	expect(
		(await client.publishReady(publicationSubject(f)))
			.readyPublicationReceiptId,
	).toBe("publication");
	expect(calls).toBe(1);
}
it(
	"verifies the distinct signed publication receipt rather than treating publish-ready as load-ready",
	publicationSignedReceipt,
);
async function currentProofBoundsStalledBodyCleanup() {
	const f = fixture();
	let calls = 0;
	const client = new ExecutionProofClient({
		origin: "https://private-backend.invalid",
		clock: () => 1000,
		readCurrentTrust: async () => f.context,
		requestSigner: {
			issuerId: "platform",
			keyId: "platform-request",
			keyRevision: 1,
			registryRevision: 1,
			privateKey: f.requestKey,
		},
		transport: async () => {
			calls++;
			return new Response(
				new ReadableStream({
					cancel: () => new Promise<void>(() => undefined),
				}),
			);
		},
	});
	const started = performance.now();
	await expect(
		client.request("current-authorization", f.current.subject),
	).rejects.toThrow("EXECUTION_PROOF_UNAVAILABLE");
	expect(performance.now() - started).toBeLessThan(2000);
	expect(calls).toBe(1);
}
it(
	"bounds current proof/body cleanup and never grants from a stalled stream",
	currentProofBoundsStalledBodyCleanup,
);
function initialFundingPolicyReferenceMustMatch() {
	const f = fixture();
	const request = signExecutionProofRequest(f.initial, f.requestKey);
	const proof = initialProof();
	const wrong = backendReply(f, request, {
		...proof,
		funding: { ...proof.funding, policyReceiptId: "other-policy" },
	});
	expect(() =>
		verifyExecutionProofResponse(wrong, request, f.context, 1002),
	).toThrow();
}
it(
	"binds signed initial funding to the original immutable policy receipt",
	initialFundingPolicyReferenceMustMatch,
);
function privatePemIsNotPublicMetadata() {
	const f = fixture();
	const request = signExecutionProofRequest(f.initial, f.requestKey);
	const keys = f.context.keys.map((key) =>
		key.role === "platform-request" ? { ...key, publicKey: f.requestKey } : key,
	);
	expect(() =>
		verifyPlatformExecutionProofRequest(request, { ...f.context, keys }, 1001),
	).toThrow();
}
it(
	"rejects a PRIVATE KEY PEM masquerading as public trust metadata",
	privatePemIsNotPublicMetadata,
);
async function liveRequestSignerAccess() {
	for (const enumerable of [false, true]) {
		const f = fixture();
		let keyReads = 0;
		let revoked = false;
		let revokeDuringTrustRead = false;
		let proofCalls = 0;
		let publicationCalls = 0;
		const requestSigner = {
			issuerId: "platform",
			keyId: "platform-request",
			keyRevision: 1,
			registryRevision: 1,
			get privateKey() {
				keyReads++;
				if (revoked) {
					throw Error("PUBLIC_SIGNER_REVOKED");
				}
				return f.requestKey;
			},
		};
		Object.defineProperty(requestSigner, "privateKey", { enumerable });
		const client = new ExecutionProofClient({
			origin: "https://private-backend.invalid",
			clock: () => 1000,
			readCurrentTrust: async () => {
				if (revokeDuringTrustRead) {
					revoked = true;
				}
				return f.context;
			},
			requestSigner,
			transport: async (url, init) => {
				expect(String(init?.body)).not.toContain("PRIVATE KEY");
				if (String(url).endsWith("/ready-publication")) {
					publicationCalls++;
					verifyExecutionReadyPublication(String(init?.body), f.context, 1000);
					throw Error("PUBLIC synthetic acknowledgement loss");
				}
				proofCalls++;
				const request = verifyPlatformExecutionProofRequest(
					String(init?.body),
					f.context,
					1000,
				);
				return Response.json(backendReply(f, request, initialProof(), 1000));
			},
		});
		expect(keyReads).toBe(0);
		requestSigner.keyId = "PUBLIC-mutated-caller-identity";
		expect(
			(await client.request("initial-admission", f.initial.subject)).action,
		).toBe("initial-admission");
		expect(keyReads).toBe(1);
		await expect(client.publishReady(publicationSubject(f))).rejects.toThrow(
			"EXECUTION_PUBLICATION_UNCERTAIN",
		);
		expect(keyReads).toBe(2);
		expect(proofCalls).toBe(1);
		expect(publicationCalls).toBe(1);
		revokeDuringTrustRead = true;
		await expect(
			client.request("initial-admission", f.initial.subject),
		).rejects.toThrow("PUBLIC_SIGNER_REVOKED");
		await expect(client.publishReady(publicationSubject(f))).rejects.toThrow(
			"PUBLIC_SIGNER_REVOKED",
		);
		expect(keyReads).toBe(4);
		expect(proofCalls).toBe(1);
		expect(publicationCalls).toBe(1);
		expect(JSON.stringify(client)).not.toContain("PRIVATE KEY");
	}
}
it(
	"preserves live signer getters without constructor reads and rechecks revocation before proof and ready sends",
	liveRequestSignerAccess,
);
