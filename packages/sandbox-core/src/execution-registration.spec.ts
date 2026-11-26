import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

import { expect, it } from "vitest";

import { deriveInitialExecutionAdmission } from "./execution-admission.js";
import { trustedExecutionIssuerSchema } from "./execution-ledger.js";
import {
	verifyPlatformExecutionProofRequest,
	signExecutionProofResponse,
} from "./execution-proof-auth.js";
import { executionProofSubjectHash } from "./execution-proof-contract.js";
import { createExecutionRegistrationGateway } from "./execution-registration-gateway.js";
import { createExecutionRegistrationRoutes } from "./execution-registration-routes.js";
import {
	ExecutionRegistrationClient,
	signExecutionRegistrationRequest,
	verifyExecutionRegistrationRequest,
	signExecutionRegistrationReceipt,
	verifyExecutionRegistrationReceipt,
	executionRegistrationPublicTrust,
} from "./execution-registration.js";

import type {
	ExecutionAllocationRecord,
	ExecutionAttemptRecord,
	ExecutionLedgerStore,
} from "./execution-ledger.js";

function fixture() {
	const vector = JSON.parse(
		readFileSync(
			new URL("./execution-admission.vectors.json", import.meta.url),
			"utf8",
		),
	) as { initial: { input: unknown } };
	const derived = deriveInitialExecutionAdmission(vector.initial.input);
	const enrollment = derived.descriptor.enrollment;
	const backend = generateKeyPairSync("ed25519");
	const platform = generateKeyPairSync("ed25519");
	const backendPrivate = backend.privateKey
		.export({ type: "pkcs8", format: "pem" })
		.toString();
	const platformPrivate = platform.privateKey
		.export({ type: "pkcs8", format: "pem" })
		.toString();
	const publicKey = backend.publicKey
		.export({ type: "spki", format: "pem" })
		.toString();
	const common = {
		backendDeploymentId: enrollment.backendDeploymentId,
		organizationId: enrollment.organizationId,
		projectId: enrollment.projectId,
		delegationHash: enrollment.delegationHash,
		status: "active" as const,
	};
	const issuer = trustedExecutionIssuerSchema.parse({
		id: enrollment.allocationIssuerId,
		organizationId: enrollment.organizationId,
		projectId: enrollment.projectId,
		trustedBackendOwnerId: enrollment.trustedBackendOwnerId,
		backendPrincipalId: enrollment.backendPrincipalId,
		backendDeploymentId: enrollment.backendDeploymentId,
		issuerRevision: 2,
		keyRevision: 3,
		publicKey,
		certifiedResourceOwnerScopeHash: enrollment.delegationHash,
		status: "active",
		publicMetadata: {
			schemaVersion: 2,
			backendOrigin: "https://backend-fixture.invalid",
			delegationHash: enrollment.delegationHash,
			requestKeyId: "platform-request",
			requestPrivateKeyRef: "server-private-key-reference",
			keys: [
				{
					...common,
					issuerId: enrollment.allocationIssuerId,
					issuerRevision: 2,
					keyId: "fixture-response-key",
					keyRevision: 3,
					registryRevision: 4,
					role: "backend-response",
					publicKey,
				},
				{
					...common,
					issuerId: "platform",
					issuerRevision: 1,
					keyId: "platform-request",
					keyRevision: 1,
					registryRevision: 1,
					role: "platform-request",
					publicKey: platform.publicKey
						.export({ type: "spki", format: "pem" })
						.toString(),
				},
			],
		},
	});
	const requestInput = {
		version: 2,
		authorityClass: "backend-execution-request",
		purpose: "execution-recovery",
		action: "register-initial",
		audience: "ploy:execution-admission:v1",
		issuerId: issuer.id,
		issuerRevision: 2,
		keyId: "fixture-response-key",
		keyRevision: 3,
		registryRevision: 4,
		nonce: "A".repeat(43),
		issuedAt: 2000,
		expiresAt: 32000,
		descriptor: derived.descriptor,
	};
	return { derived, issuer, backendPrivate, platformPrivate, requestInput };
}
function requestBindingAndRevocation() {
	const f = fixture();
	const request = signExecutionRegistrationRequest(
		f.requestInput,
		f.backendPrivate,
	);
	expect(
		verifyExecutionRegistrationRequest(request, f.issuer, 2001).action,
	).toBe("register-initial");
	expect(() =>
		verifyExecutionRegistrationRequest(
			{ ...request, purpose: "terminal" },
			f.issuer,
			2001,
		),
	).toThrow();
	expect(() =>
		verifyExecutionRegistrationRequest(
			request,
			{ ...f.issuer, status: "revoked" },
			2001,
		),
	).toThrow();
	expect(() =>
		verifyExecutionRegistrationRequest(
			request,
			{ ...f.issuer, keyRevision: 4 },
			2001,
		),
	).toThrow();
	expect(() =>
		verifyExecutionRegistrationRequest(request, f.issuer, 32000),
	).toThrow();
	expect(() =>
		verifyExecutionRegistrationRequest(
			'{"version":2,"version":2}',
			f.issuer,
			2001,
		),
	).toThrow();
}
function receiptFor(
	f: ReturnType<typeof fixture>,
	request: ReturnType<typeof signExecutionRegistrationRequest>,
) {
	return signExecutionRegistrationReceipt(
		{
			version: 2,
			authorityClass: "platform-execution-receipt",
			purpose: "execution-recovery",
			action: request.action,
			audience: `backend-execution:${f.issuer.backendDeploymentId}:v2`,
			platformIssuerId: "platform",
			keyId: "platform-request",
			keyRevision: 1,
			registryRevision: 1,
			nonce: request.nonce,
			requestHash: request.requestHash,
			issuedAt: 2000,
			expiresAt: request.expiresAt,
			registration: {
				registrationId: f.derived.receipts.originalAdmissionReceiptId,
				allocationId: f.derived.allocationId,
				attemptId: f.derived.subject.attemptId,
				epoch: 1,
				bootId: f.derived.subject.bootId,
				parentContentHash: f.derived.parentContentHash,
				reservationIntentHash: f.derived.reservationIntentHash,
				originalExecutionExpiresAt: f.derived.subject.executionExpiresAt,
				state: "reserved",
			},
		},
		f.platformPrivate,
	);
}
function signedMetadataIsNotRootGrant() {
	const f = fixture();
	const request = signExecutionRegistrationRequest(
		f.requestInput,
		f.backendPrivate,
	);
	const response = receiptFor(f, request);
	expect(
		verifyExecutionRegistrationReceipt(response, request, f.issuer, 2001)
			.registration.state,
	).toBe("reserved");
	expect(() =>
		verifyExecutionRegistrationReceipt(
			{ ...response, nonce: "B".repeat(43) },
			request,
			f.issuer,
			2001,
		),
	).toThrow();
	expect(() =>
		verifyExecutionRegistrationReceipt(
			response,
			request,
			{ ...f.issuer, status: "revoked" },
			2001,
		),
	).toThrow();
}
async function boundedFixedClient() {
	const f = fixture();
	let calls = 0;
	let reads = 0;
	const client = new ExecutionRegistrationClient({
		origin: "https://platform-fixture.invalid",
		issuer: async () => {
			reads++;
			return executionRegistrationPublicTrust(f.issuer);
		},
		backendPrivateKey: f.backendPrivate,
		clock: () => 2000,
		transport: async (url, init) => {
			calls++;
			expect(String(url)).toBe(
				`https://platform-fixture.invalid/execution-backends/${f.issuer.id}/initial`,
			);
			expect(init?.redirect).toBe("manual");
			expect(String(init?.body)).not.toContain("PRIVATE KEY");
			return Response.json(
				receiptFor(
					f,
					verifyExecutionRegistrationRequest(
						String(init?.body),
						f.issuer,
						2000,
					),
				),
			);
		},
	});
	expect(
		(await client.request("register-initial", f.derived.descriptor))
			.registration.allocationId,
	).toBe(f.derived.allocationId);
	expect(calls).toBe(1);
	expect(reads).toBe(2);
	expect(JSON.stringify(client)).not.toContain("PRIVATE KEY");
}
async function lostAckNeverReplays() {
	const f = fixture();
	let calls = 0;
	const client = new ExecutionRegistrationClient({
		origin: "https://platform-fixture.invalid",
		issuer: async () => executionRegistrationPublicTrust(f.issuer),
		backendPrivateKey: f.backendPrivate,
		clock: () => 2000,
		transport: async () => {
			calls++;
			throw new Error("lost accepted acknowledgement");
		},
	});
	await expect(
		client.request("register-initial", f.derived.descriptor),
	).rejects.toThrow("EXECUTION_REGISTRATION_UNCERTAIN");
	expect(calls).toBe(1);
}
function readonlyReceiptAfterOriginalExpiry() {
	const f = fixture();
	const request = signExecutionRegistrationRequest(
		{
			...f.requestInput,
			action: "initial-metadata",
			audience: "ploy:execution-read:v1",
			issuedAt: 200000,
			expiresAt: 230000,
		},
		f.backendPrivate,
	);
	expect(
		verifyExecutionRegistrationRequest(request, f.issuer, 200001).action,
	).toBe("initial-metadata");
	expect(() =>
		verifyExecutionRegistrationRequest(
			signExecutionRegistrationRequest(
				{ ...f.requestInput, issuedAt: 200000, expiresAt: 230000 },
				f.backendPrivate,
			),
			f.issuer,
			200001,
		),
	).toThrow();
}
it(
	"authenticates CURRENT enrolled caller with exact scoped source descriptor and no startup enrollment",
	requestBindingAndRevocation,
);
it(
	"verifies only exact signed metadata receipt; never infers a Root control grant",
	signedMetadataIsNotRootGrant,
);
it(
	"uses real fixed bounded backend-to-Ploy transport and rereads current enrollment",
	boundedFixedClient,
);
it(
	"marks a dispatched lost register acknowledgement uncertain without replay",
	lostAckNeverReplays,
);
it(
	"separates fresh read-only receipt lookup from forbidden expired admission",
	readonlyReceiptAfterOriginalExpiry,
);
async function actualFixedHandlerAndSourceRead() {
	const f = fixture();
	let parent: ExecutionAllocationRecord | null = null;
	let first: ExecutionAttemptRecord | null = null;
	let reserves = 0;
	let sourceReads = 0;
	const store: ExecutionLedgerStore = {
		issuer: async () => f.issuer,
		withAllocationLock: async (_scope, run) => await run(),
		allocation: async () => parent,
		attempt: async () => first,
		reserveInitial: async (allocation, attempt) => {
			reserves++;
			parent = allocation;
			first = attempt;
		},
		reserveNext: async () => {
			throw new Error("Not an initial-metadata operation");
		},
		updateAttempt: async () => {
			throw new Error("Not an initial-metadata operation");
		},
	};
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
	const internal = createExecutionRegistrationRoutes({
		store,
		findIssuer: async () => f.issuer,
		clock: () => 2000,
		loadPlatformSigner: async () => ({
			issuerId: "platform",
			keyId: "platform-request",
			keyRevision: 1,
			registryRevision: 1,
			privateKey: f.platformPrivate,
		}),
		loadRegistrationPlan: async () => ({
			provider: "synthetic-metadata-only",
			image: "fixture-no-provider",
			platformControllerSha256: "b".repeat(64),
		}),
		transport: async (url, init) => {
			sourceReads++;
			expect(String(url)).toBe(
				"https://backend-fixture.invalid/internal/authority/v2/proof",
			);
			const request = verifyPlatformExecutionProofRequest(
				String(init?.body),
				context,
				2000,
			);
			// Simulated private FIRST source record; never accept the incoming subject as its own source.
			expect(request.subject).toEqual(f.derived.subject);
			return Response.json(
				signExecutionProofResponse(
					{
						version: 2,
						authorityClass: "backend-proof-response",
						issuerId: f.issuer.id,
						issuerRevision: 2,
						keyId: "fixture-response-key",
						keyRevision: 3,
						registryRevision: 4,
						backendDeploymentId: f.issuer.backendDeploymentId,
						purpose: "execution-recovery",
						action: "initial-admission",
						audience: request.audience,
						nonce: request.nonce,
						requestHash: request.requestHash,
						subjectHash: executionProofSubjectHash(request),
						subject: f.derived.subject,
						issuedAt: 2000,
						expiresAt: request.expiresAt,
						proof: {
							ownerRevision: 11,
							repositoryAuthorizationRevision: 13,
							credentialAuthorizationRevision: 17,
							configurationPolicyRevision: 7,
							credentialBindingHash: "c".repeat(64),
							policyPublicationHash:
								f.derived.descriptor.policy.policyPublicationHash,
							applicationRuntimeSha256:
								f.derived.subject.applicationRuntimeSha256,
							current: true,
							admissionReceiptId: f.derived.receipts.originalAdmissionReceiptId,
							reservationId: f.derived.subject.reservationId,
							originalExecutionExpiresAt: f.derived.subject.executionExpiresAt,
							parentContentHash: f.derived.parentContentHash,
							parentContentRevision: f.derived.subject.parentContentRevision,
							funding: {
								kind: "initial",
								heldSandbox: true,
								heldTurn: true,
								dailyTurnDebit: 1,
								sandboxReservationId: f.derived.subject.reservationId,
								turnReservationId: "committed-source-turn",
								policyReceiptId: f.derived.receipts.originalFundingReceiptId,
							},
						},
					},
					f.backendPrivate,
				),
			);
		},
	});
	const gateway = createExecutionRegistrationGateway(
		async (path, request) =>
			await internal.request(`/${request.issuerId}/${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(request),
			}),
	);
	const client = new ExecutionRegistrationClient({
		origin: "https://platform-fixture.invalid",
		issuer: async () => executionRegistrationPublicTrust(f.issuer),
		backendPrivateKey: f.backendPrivate,
		clock: () => 2000,
		transport: async (url, init) =>
			await gateway.request(
				new URL(String(url)).pathname.replace("/execution-backends", ""),
				init,
			),
	});
	const result = await client.request("register-initial", f.derived.descriptor);
	expect(result.registration.state).toBe("reserved");
	expect(reserves).toBe(1);
	expect(sourceReads).toBe(1);
	await client.request("register-initial", f.derived.descriptor);
	expect(reserves).toBe(1);
	expect(sourceReads).toBe(1);
	await client.request("initial-metadata", f.derived.descriptor);
	expect(reserves).toBe(1);
	expect(sourceReads).toBe(1);
}
it(
	"connects actual fixed gateway/handler/signed FIRST-source read to immutable metadata without any provider call",
	actualFixedHandlerAndSourceRead,
);
async function noFirstFactsNoMetadataWrite() {
	const f = fixture();
	let writes = 0;
	const store: ExecutionLedgerStore = {
		issuer: async () => f.issuer,
		withAllocationLock: async (_scope, run) => await run(),
		allocation: async () => null,
		attempt: async () => null,
		reserveInitial: async () => {
			writes++;
		},
		reserveNext: async () => {
			writes++;
		},
		updateAttempt: async () => {
			writes++;
		},
	};
	const signer = {
		issuerId: "platform",
		keyId: "platform-request",
		keyRevision: 1,
		registryRevision: 1,
		privateKey: f.platformPrivate,
	};
	for (const missing of ["plan", "source"] as const) {
		let sourceCalls = 0;
		const routes = createExecutionRegistrationRoutes({
			store,
			findIssuer: async () => f.issuer,
			clock: () => 2000,
			loadPlatformSigner: async () => signer,
			loadRegistrationPlan: async () =>
				missing === "plan"
					? null
					: {
							provider: "synthetic",
							image: "fixture",
							platformControllerSha256: "a".repeat(64),
						},
			transport: async () => {
				sourceCalls++;
				return Response.json(
					{ code: "FIRST_DESCRIPTOR_MISSING" },
					{ status: 409 },
				);
			},
		});
		const request = signExecutionRegistrationRequest(
			f.requestInput,
			f.backendPrivate,
		);
		const response = await routes.request(`/${f.issuer.id}/initial`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(request),
		});
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(sourceCalls).toBe(missing === "plan" ? 0 : 1);
		expect(writes).toBe(0);
	}
}
async function gatewayDoesNotGrantFromTransportAuth() {
	let relays = 0;
	const routes = createExecutionRegistrationGateway(async () => {
		relays++;
		return Response.json({ impossible: true });
	});
	const response = await routes.request("/issuer/initial", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: "Bearer platform-transport-is-not-enrollment",
		},
		body: JSON.stringify({
			issuerId: "issuer",
			trusted: true,
			action: "register-initial",
		}),
	});
	expect(response.status).toBe(401);
	expect(relays).toBe(0);
}
it(
	"denies missing real FIRST proof or private plan before any metadata reservation",
	noFirstFactsNoMetadataWrite,
);
it(
	"never turns generic platform transport or trusted labels into enrolled execution authority",
	gatewayDoesNotGrantFromTransportAuth,
);
function publicRegistrationGoldens() {
	const vectors = JSON.parse(
		readFileSync(
			new URL("./execution-registration.vectors.json", import.meta.url),
			"utf8",
		),
	) as {
		issuer: ReturnType<typeof executionRegistrationPublicTrust>;
		initial: {
			request: ReturnType<typeof signExecutionRegistrationRequest>;
			response: unknown;
			verificationNow: number;
		};
		historicalMetadata: {
			request: ReturnType<typeof signExecutionRegistrationRequest>;
			response: unknown;
			verificationNow: number;
		};
	};
	for (const frame of [vectors.initial, vectors.historicalMetadata]) {
		verifyExecutionRegistrationRequest(
			frame.request,
			vectors.issuer,
			frame.verificationNow,
		);
		verifyExecutionRegistrationReceipt(
			frame.response,
			frame.request,
			vectors.issuer,
			frame.verificationNow,
		);
	}
	expect(JSON.stringify(vectors)).not.toContain("PRIVATE KEY");
}
it(
	"verifies portable public source-to-Ploy metadata request/receipt goldens without Root grant",
	publicRegistrationGoldens,
);
function publicTrustHasNoServerAlias() {
	const f = fixture();
	const trust = executionRegistrationPublicTrust(f.issuer);
	expect(Object.keys(trust).sort()).toEqual(
		[
			"allocationIssuerId",
			"backendDeploymentId",
			"backendPrincipalId",
			"delegationHash",
			"keys",
			"organizationId",
			"projectId",
			"trustedBackendOwnerId",
		].sort(),
	);
	expect(JSON.stringify(trust)).not.toContain("requestPrivateKeyRef");
	const request = signExecutionRegistrationRequest(
		f.requestInput,
		f.backendPrivate,
	);
	expect(
		verifyExecutionRegistrationRequest(request, trust, 2001).issuerId,
	).toBe(f.issuer.id);
	expect(
		verifyExecutionRegistrationReceipt(
			receiptFor(f, request),
			request,
			trust,
			2001,
		).registration.state,
	).toBe("reserved");
}
it(
	"uses exact source-owned CURRENT public trust without Ploy server keystore aliases or fabricated defaults",
	publicTrustHasNoServerAlias,
);
async function gatewayRelaysFetchResponses() {
	const f = fixture();
	const server = createServer((_req, res) => {
		res.writeHead(409, { "content-type": "application/json" });
		res.end(JSON.stringify({ code: "FIRST_DESCRIPTOR_MISSING" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("no server address");
		}
		// A real fetch() response has immutable headers, unlike app.request().
		const routes = createExecutionRegistrationGateway(
			async () =>
				await fetch(`http://127.0.0.1:${String(address.port)}/`, {
					method: "POST",
				}),
		);
		const request = signExecutionRegistrationRequest(
			f.requestInput,
			f.backendPrivate,
		);
		const response = await routes.request(`/${request.issuerId}/initial`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(request),
		});
		expect(response.status).toBe(409);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("content-type")).toBe("application/json");
		expect(await response.json()).toEqual({
			code: "FIRST_DESCRIPTOR_MISSING",
		});
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}
it(
	"relays fetch responses with immutable headers instead of throwing",
	gatewayRelaysFetchResponses,
);
