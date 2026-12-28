import { describe, expect, it, vi } from "vitest";

import {
	executionCanonicalHash,
	executionProofSubjectHash,
	signExecutionProofResponse,
	verifyPlatformExecutionProofRequest,
	executionRegistrationPublicTrust,
	readExecutionControlPin,
	signExecutionControlMetadataRequest,
	verifyExecutionControlMetadataReply,
	ExecutionControlMetadataClient,
	createExecutionControlMetadataRoutes,
} from "@meetploy/sandbox-core";

import { executionLedgerStore } from "./execution-ledger-store.js";
import {
	fixture,
	ownedPgFixture,
} from "./testing/execution-controller.fixture.js";
import { syntheticRootCustody } from "./testing/root-custody.fixture.js";

import type {
	ExecutionLedgerStore,
	ExecutionControlMetadataServiceOptions,
} from "@meetploy/sandbox-core";

async function metadataFixture(
	f = fixture(),
	store: ExecutionLedgerStore = f.options.store,
) {
	const evidence = await f.service.install(f.scope, f.initial.attemptId);
	expect(f.allocation.status).toBe("open");
	const hash = "a".repeat(64);
	let wall = Date.now(),
		mono = 0;
	let afterProof: () => void = () => undefined;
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
	const input = {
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
			idempotencyKey: "fixture-metadata-read",
			nonce: Buffer.alloc(32, 3).toString("base64url"),
			issuedAt: wall,
			expiresAt: wall + 30000,
		},
		subject,
	};
	const request = signExecutionControlMetadataRequest(input, f.secrets[2]);
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		const proofRequest = verifyPlatformExecutionProofRequest(
			JSON.parse(String(init?.body)),
			executionRegistrationPublicTrust(f.issuer),
			wall,
		);
		if (proofRequest.action !== "current-authorization") {
			throw new Error("Unexpected Source proof action");
		}
		const response = signExecutionProofResponse(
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
				issuedAt: wall,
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
		);
		afterProof();
		return Response.json(response);
	});
	const options: ExecutionControlMetadataServiceOptions = {
		store,
		transport,
		clock: () => wall,
		monotonic: () => mono,
		loadSigners: vi.fn(async () => {
			const signers = await f.options.loadSigners();
			return signers
				? { request: signers.request, snapshot: signers.evidence }
				: null;
		}),
	};
	return {
		...f,
		input,
		request,
		options,
		transport,
		wall: () => wall,
		afterProof: (fn: () => void) => {
			afterProof = fn;
		},
		advance: (ms: number) => {
			wall += ms;
			mono += ms;
		},
	};
}

describe("backend-only authenticated read of actual control pins, no mutation or effect", () => {
	it("projects actual Ploy CAS and signed Source revisions without inventing aliases or a readiness grant", async () => {
		const f = await metadataFixture();
		const update = vi.spyOn(f.options.store, "updateAttempt").mockClear();
		const result = await readExecutionControlPin(f.request, f.options);
		expect(result.pin.allocationCasRevision).toBe(f.allocation.casRevision);
		expect(result.pin.attemptCasRevision).toBe(f.attempt().casRevision);
		expect(result.pin.ownerRevision).toBe(7);
		expect(result.pin.repositoryAuthorizationRevision).toBe(13);
		expect(result.pin.configurationPolicyRevision).toBe(19);
		expect(result.pin.policyPublicationHash).toBe("c".repeat(64));
		expect(result.pin.controllerRegistrationRevision).toBe(
			f.request.subject.controllerReadyEvidence.registrationRevision,
		);
		expect(result.metadataOnly).toBe(true);
		expect(result.runtimeAvailable).toBe(false);
		expect(result.backupBindingHash).toBeNull(); // Initial admission has NO invented backup.
		expect(update).not.toHaveBeenCalled();
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
		expect(f.transport).toHaveBeenCalledTimes(1);
		expect(
			verifyExecutionControlMetadataReply(
				result,
				f.request,
				executionRegistrationPublicTrust(f.issuer),
				f.wall(),
			),
		).toEqual(result);
	});
	it.each(["owner", "epoch", "boot", "stage", "closed", "held", "unknown"])(
		"denies actual %s mismatch before any Source request or key load",
		async (mode) => {
			const f = await metadataFixture();
			const input = structuredClone(f.input);
			if (mode === "owner") {
				input.subject.taskOwnerId = "other-owner";
			}
			if (mode === "epoch") {
				input.subject.epoch++;
				input.assertion.epoch++;
			}
			if (mode === "boot") {
				input.subject.bootId = "other-boot";
				input.assertion.bootId = "other-boot";
			}
			if (mode === "stage") {
				input.subject.expectedStageReceiptId = "other-stage";
			}
			if (mode === "closed") {
				f.allocation.status = "closed";
			}
			if (mode === "held") {
				f.allocation.status = "held";
			}
			if (mode === "unknown") {
				f.attempt().journal.slots["application-bootstrap"] = {
					requestHash: "a".repeat(64),
					idempotencyKey: "unknown",
					state: "unknown",
				};
			}
			const request = signExecutionControlMetadataRequest(input, f.secrets[2]);
			await expect(readExecutionControlPin(request, f.options)).rejects.toThrow(
				"EXECUTION_CONTROL_METADATA_UNAVAILABLE",
			);
			expect(f.transport).not.toHaveBeenCalled();
			expect(f.options.loadSigners).not.toHaveBeenCalled();
		},
	);
	it.each(["issuer", "controller-key", "CAS"])(
		"rechecks current %s after signed Source proof",
		async (mode) => {
			const f = await metadataFixture();
			f.afterProof(() => {
				if (mode === "issuer") {
					f.issuer.status = "revoked";
				}
				if (mode === "controller-key") {
					f.issuer.publicMetadata.keys.find(
						(key) => key.role === "controller-evidence",
					)!.status = "revoked";
				}
				if (mode === "CAS") {
					f.attempt().casRevision++;
				}
			});
			await expect(
				readExecutionControlPin(f.request, f.options),
			).rejects.toThrow();
			expect(f.runtime.exec).toHaveBeenCalledTimes(1);
		},
	);
	it("includes initial database lookups in the original read deadline and stops later lookups", async () => {
		const f = await metadataFixture();
		const read = f.options.store.allocation;
		const attempt = vi.spyOn(f.options.store, "attempt").mockClear();
		f.options.store.allocation = vi.fn(
			async (...args: Parameters<typeof read>) => {
				const row = await read(...args);
				f.advance(30000);
				return row;
			},
		);
		await expect(
			readExecutionControlPin(f.request, f.options),
		).rejects.toThrow();
		expect(attempt).not.toHaveBeenCalled();
		expect(f.options.loadSigners).not.toHaveBeenCalled();
	});
	it("rejects a lost actual lock before signer lookup", async () => {
		const f = await metadataFixture();
		const read = f.options.store.attempt;
		f.options.store.attempt = vi.fn(
			async (...args: Parameters<typeof read>) => {
				const row = await read(...args);
				f.loseLock();
				return row;
			},
		);
		await expect(
			readExecutionControlPin(f.request, f.options),
		).rejects.toThrow();
		expect(f.transport).not.toHaveBeenCalled();
		expect(f.options.loadSigners).not.toHaveBeenCalled();
	});
	it("does not return a late successful proof or renew the read deadline", async () => {
		const f = await metadataFixture();
		f.afterProof(() => f.advance(30000));
		await expect(
			readExecutionControlPin(f.request, f.options),
		).rejects.toThrow();
		expect(f.transport).toHaveBeenCalledTimes(1);
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	});
});
function metadataClient(
	f: Awaited<ReturnType<typeof metadataFixture>>,
	transport: typeof fetch,
) {
	const key = f.issuer.publicMetadata.keys.find(
		(value) => value.role === "backend-response",
	);
	if (!key) {
		throw new Error("Synthetic backend identity missing");
	}
	return new ExecutionControlMetadataClient({
		origin: "https://owned-platform.invalid",
		readCurrentTrust: async () => executionRegistrationPublicTrust(f.issuer),
		signer: {
			issuerId: f.issuer.id,
			keyId: key.keyId,
			privateKey: f.secrets[2],
		},
		transport,
		clock: f.options.clock,
		monotonic: f.options.monotonic,
	});
}
it("runs one actual Hono read plus signed Source proof and verifies authoritative pins without claiming readiness", async () => {
	const f = await metadataFixture();
	const app = createExecutionControlMetadataRoutes(f.options);
	const http = vi.fn<typeof fetch>(
		async (url, init) => await app.request(String(url), init),
	);
	const result = await metadataClient(f, http).read(
		f.request.subject,
		f.request.assertion.contentHash,
		"explicit-pin-read",
	);
	expect(result.pin.attemptCasRevision).toBe(f.attempt().casRevision);
	expect(result.pin.ownerRevision).toBe(7);
	expect(result.metadataOnly).toBe(true);
	expect(result.runtimeAvailable).toBe(false);
	expect(http).toHaveBeenCalledTimes(1);
	expect(f.transport).toHaveBeenCalledTimes(1);
	expect(f.runtime.exec).toHaveBeenCalledTimes(1);
});
it("rereads CURRENT Source trust after HTTP and never reuses a revoked signing identity", async () => {
	const f = await metadataFixture();
	const app = createExecutionControlMetadataRoutes(f.options);
	const http = vi.fn<typeof fetch>(async (url, init) => {
		const response = await app.request(String(url), init);
		f.issuer.publicMetadata.keys.find(
			(value) => value.role === "backend-response",
		)!.status = "revoked";
		return response;
	});
	await expect(
		metadataClient(f, http).read(
			f.request.subject,
			f.request.assertion.contentHash,
			"explicit-pin-read",
		),
	).rejects.toThrow("EXECUTION_CONTROL_METADATA_UNAVAILABLE");
	expect(http).toHaveBeenCalledTimes(1);
});
it("does not retry or expose a private error body after HTTP failure", async () => {
	const f = await metadataFixture();
	const http = vi.fn<typeof fetch>(
		async () => new Response("SECRET_DO_NOT_ECHO", { status: 503 }),
	);
	await expect(
		metadataClient(f, http).read(
			f.request.subject,
			f.request.assertion.contentHash,
			"explicit-pin-read",
		),
	).rejects.toThrow(/^EXECUTION_CONTROL_METADATA_UNAVAILABLE$/);
	expect(http).toHaveBeenCalledTimes(1);
	expect(f.transport).not.toHaveBeenCalled();
});
it("cancels a stalled response body when the same original read deadline expires", async () => {
	const f = await metadataFixture();
	let cancelled = false;
	const http = vi.fn<typeof fetch>(
		async () =>
			new Response(
				new ReadableStream({
					pull: async () => await new Promise<never>(() => undefined),
					cancel: () => {
						cancelled = true;
					},
				}),
			),
	);
	vi.useFakeTimers();
	try {
		const rejected = expect(
			metadataClient(f, http).read(
				f.request.subject,
				f.request.assertion.contentHash,
				"explicit-pin-read",
			),
		).rejects.toThrow("EXECUTION_CONTROL_METADATA_UNAVAILABLE");
		await vi.advanceTimersByTimeAsync(30000);
		await rejected;
		expect(http).toHaveBeenCalledTimes(1);
		expect(cancelled).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});
it("does not restart the server read window after a slow HTTP body", async () => {
	const f = await metadataFixture();
	const readIssuer = vi.spyOn(f.options.store, "issuer").mockClear();
	const options = {
		...f.options,
		requestWindow: { wallStart: f.wall() - 35000, monotonicStart: -35000 },
	};
	await expect(readExecutionControlPin(f.request, options)).rejects.toThrow(
		"EXECUTION_CONTROL_METADATA_UNAVAILABLE",
	);
	expect(readIssuer).not.toHaveBeenCalled();
	expect(f.options.loadSigners).not.toHaveBeenCalled();
});
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"reads actual committed Ploy rows and Source revisions without changing any persistent CAS or journal",
	async () => {
		const owned = await ownedPgFixture();
		try {
			const f = await metadataFixture(owned, executionLedgerStore);
			const state = () =>
				executionLedgerStore.withAllocationLock(f.scope, async () => ({
					allocation: await executionLedgerStore.allocation(f.scope),
					attempt: await executionLedgerStore.attempt(f.scope, owned.attemptId),
				}));
			const before = await state();
			const reply = await readExecutionControlPin(f.request, f.options);
			const after = await state();
			expect(after).toEqual(before);
			expect(reply.pin.allocationCasRevision).toBe(
				after.allocation?.casRevision,
			);
			expect(reply.pin.attemptCasRevision).toBe(after.attempt?.casRevision);
			expect(reply.attemptReceiptId).toBe(
				after.attempt?.journal.slots.create?.receiptId,
			);
			expect(reply.pin.ownerRevision).toBe(7);
			expect(reply.metadataOnly).toBe(true);
			expect(reply.runtimeAvailable).toBe(false);
			expect(f.runtime.exec).toHaveBeenCalledTimes(1);
		} finally {
			await owned.cleanup();
		}
	},
);

it.each(["observing", "unknown"] as const)(
	"independent Root custody %s never becomes a metadata permission on an open parent",
	async (state) => {
		const f = await metadataFixture();
		f.attempt().journal.rootTransport = {
			...syntheticRootCustody(f.allocation, f.attempt(), f.wall()),
			state,
		};
		await expect(
			readExecutionControlPin(f.request, f.options),
		).rejects.toThrow();
		expect(f.transport).not.toHaveBeenCalled();
	},
);
