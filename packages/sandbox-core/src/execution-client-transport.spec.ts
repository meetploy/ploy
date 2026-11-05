import { describe, expect, it, vi } from "vitest";

import { ExecutionControlMetadataClient } from "./execution-control-metadata-client.js";
import { ExecutionProofClient } from "./execution-proof-client.js";
import { ExecutionRegistrationClient } from "./execution-registration.js";
import { executionClientTransportFixture } from "./testing/execution-client-transport.fixture.js";

import type { ExecutionClientKind } from "./testing/execution-client-transport.fixture.js";

const kinds = ["proof", "metadata", "registration"] as const;
type Fixture = ReturnType<typeof executionClientTransportFixture>;
function clientFor(
	f: Fixture,
	kind: ExecutionClientKind,
	transport: typeof fetch,
) {
	if (kind === "proof") {
		const client = new ExecutionProofClient({
			origin: "https://public-synthetic.invalid",
			clock: () => f.now,
			readCurrentTrust: async () => f.trust,
			requestSigner: {
				issuerId: f.platform.issuerId,
				keyId: f.platform.keyId,
				keyRevision: f.platform.keyRevision,
				registryRevision: f.platform.registryRevision,
				privateKey: f.platformPrivateKey,
			},
			transport,
		});
		return {
			run: () => client.request("initial-admission", f.proofSubject),
			client,
		};
	}
	if (kind === "metadata") {
		const client = new ExecutionControlMetadataClient({
			origin: "https://public-synthetic.invalid",
			clock: () => f.now,
			monotonic: () => 0,
			readCurrentTrust: async () => f.trust,
			signer: {
				issuerId: f.backend.issuerId,
				keyId: f.backend.keyId,
				privateKey: f.backendPrivateKey,
			},
			transport,
		});
		return {
			run: () =>
				client.read(f.metadataSubject, f.contentHash, "public-synthetic-read"),
			client,
		};
	}
	const client = new ExecutionRegistrationClient({
		origin: "https://public-synthetic.invalid",
		clock: () => f.now,
		issuer: async () => f.registrationTrust,
		backendPrivateKey: f.backendPrivateKey,
		transport,
	});
	return {
		run: () => client.request("register-initial", f.descriptor),
		client,
	};
}
function forbiddenResponse(status: number, redirected: boolean) {
	const touched = { body: 0, ok: 0, headers: 0, status: 0 };
	const events: string[] = [];
	const response = Object.defineProperties(
		{},
		{
			redirected: {
				get: () => {
					events.push("redirected");
					return redirected;
				},
			},
			status: {
				get: () => {
					events.push("status");
					touched.status++;
					return status;
				},
			},
			body: {
				get: () => {
					events.push("cleanup-body");
					touched.body++;
					throw new Error("PUBLIC forbidden body getter");
				},
			},
			ok: {
				get: () => {
					touched.ok++;
					throw new Error("PUBLIC forbidden ok getter");
				},
			},
			headers: {
				get: () => {
					touched.headers++;
					throw new Error("PUBLIC forbidden headers getter");
				},
			},
		},
	) as Response;
	return { response, touched, events };
}
function expectMappedFailure(kind: ExecutionClientKind, error: unknown) {
	if (kind === "proof") {
		expect(error).toBeInstanceOf(TypeError);
		expect((error as Error).message).toBe("Redirect response rejected");
	} else {
		expect(error).toMatchObject({
			code:
				kind === "metadata"
					? "EXECUTION_CONTROL_METADATA_UNAVAILABLE"
					: "EXECUTION_REGISTRATION_UNCERTAIN",
		});
	}
}
async function customTransportReceiver(kind: ExecutionClientKind) {
	const f = executionClientTransportFixture();
	const transport = vi.fn<typeof fetch>(async function (
		this: unknown,
		_url,
		init,
	) {
		expect(this).toBeUndefined();
		return Response.json(f.reply(kind, String(init?.body)));
	});
	await expect(clientFor(f, kind, transport).run()).resolves.toBeDefined();
	expect(transport).toHaveBeenCalledTimes(1);
}
async function registrationMetadataRedirectRemainsUnavailable() {
	const f = executionClientTransportFixture();
	const r = forbiddenResponse(302, false);
	const transport = vi.fn<typeof fetch>(async () => r.response);
	const client = new ExecutionRegistrationClient({
		origin: "https://public-synthetic.invalid",
		clock: () => f.now,
		issuer: async () => f.registrationTrust,
		backendPrivateKey: f.backendPrivateKey,
		transport,
	});
	await expect(
		client.request("initial-metadata", f.descriptor),
	).rejects.toMatchObject({ code: "EXECUTION_REGISTRATION_UNAVAILABLE" });
	expect(transport).toHaveBeenCalledTimes(1);
	expect(r.touched).toMatchObject({ body: 1, ok: 0, headers: 0 });
	expect(r.events.indexOf("status")).toBeLessThan(
		r.events.indexOf("cleanup-body"),
	);
}
function redirectDisposalTests() {
	const modes = ["normal", "stalled", "rejecting"] as const;
	const cases = kinds.flatMap((kind) =>
		modes.map((mode) => [kind, mode] as const),
	);
	it.each(cases)(
		"%s redirect disposal with %s cancel never delays or replaces rejection",
		async (kind, mode) => {
			const f = executionClientTransportFixture();
			let cancelled = 0;
			const body = new ReadableStream<Uint8Array>({
				cancel() {
					cancelled++;
					if (mode === "stalled") {
						return new Promise<void>(() => undefined);
					}
					if (mode === "rejecting") {
						return Promise.reject(new Error("PUBLIC synthetic cancel failure"));
					}
					return undefined;
				},
			});
			const reader = vi.spyOn(body, "getReader");
			const transport = vi.fn<typeof fetch>(
				async () => new Response(body, { status: 302 }),
			);
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const error = await Promise.race([
					clientFor(f, kind, transport)
						.run()
						.catch((e: unknown) => e),
					new Promise<never>((_resolve, reject) => {
						timer = setTimeout(
							() =>
								reject(new Error("PUBLIC redirect disposal delayed rejection")),
							1000,
						);
					}),
				]);
				expectMappedFailure(kind, error);
				expect(cancelled).toBe(1);
				expect(reader).not.toHaveBeenCalled();
				expect(transport).toHaveBeenCalledTimes(1);
			} finally {
				if (timer) {
					clearTimeout(timer);
				}
			}
		},
	);
}
function nodeClientTransportTests() {
	describe.each(kinds)("%s client redirect boundary", (kind) => {
		it.each(Array.from({ length: 100 }, (_, i) => 300 + i))(
			"rejects status %s before payload/status classification without replay",
			async (status) => {
				const f = executionClientTransportFixture();
				const r = forbiddenResponse(status, false);
				const transport = vi.fn<typeof fetch>(async () => r.response);
				const error = await clientFor(f, kind, transport)
					.run()
					.catch((e: unknown) => e);
				expectMappedFailure(kind, error);
				expect(transport).toHaveBeenCalledTimes(1);
				expect(transport.mock.calls[0][1]?.redirect).toBe("manual");
				expect(transport.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
				// One best-effort cleanup lookup AFTER redirect classification, never body bytes or reader access.
				expect(r.touched).toMatchObject({ body: 1, ok: 0, headers: 0 });
				expect(r.events[0]).toBe("redirected");
				expect(r.events.indexOf("status")).toBeLessThan(
					r.events.indexOf("cleanup-body"),
				);
			},
		);
		it("classifies an already-redirected 200 before status, with cleanup errors contained", async () => {
			const f = executionClientTransportFixture();
			const r = forbiddenResponse(200, true);
			const transport = vi.fn<typeof fetch>(async () => r.response);
			const error = await clientFor(f, kind, transport)
				.run()
				.catch((e: unknown) => e);
			expectMappedFailure(kind, error);
			expect(transport).toHaveBeenCalledTimes(1);
			expect(r.touched).toEqual({ body: 1, ok: 0, headers: 0, status: 0 });
			expect(r.events).toEqual(["redirected", "cleanup-body"]);
		});
		it("still verifies one valid signed 200 and never serializes a signing key", async () => {
			const f = executionClientTransportFixture();
			const transport = vi.fn<typeof fetch>(async (_url, init) => {
				expect(init?.redirect).toBe("manual");
				const body = String(init?.body);
				expect(body).not.toContain("PRIVATE KEY");
				return Response.json(f.reply(kind, body));
			});
			const c = clientFor(f, kind, transport);
			await expect(c.run()).resolves.toBeDefined();
			expect(transport).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(c.client)).not.toContain("PRIVATE KEY");
		});
	});
	describe.each(["proof", "metadata"] as const)(
		"%s existing revocable signer snapshot",
		(kind) => {
			function setup() {
				const f = executionClientTransportFixture();
				let reads = 0;
				const signer = {
					issuerId: kind === "proof" ? f.platform.issuerId : f.backend.issuerId,
					keyId: kind === "proof" ? f.platform.keyId : f.backend.keyId,
					keyRevision: f.platform.keyRevision,
					registryRevision: f.platform.registryRevision,
					live: true,
					get privateKey() {
						expect(this).toBe(signer);
						reads++;
						if (!this.live) {
							throw new Error("PUBLIC synthetic signer revoked");
						}
						return kind === "proof"
							? f.platformPrivateKey
							: f.backendPrivateKey;
					},
				};
				const transport = vi.fn<typeof fetch>(async (_url, init) =>
					Response.json(f.reply(kind, String(init?.body))),
				);
				const client =
					kind === "proof"
						? new ExecutionProofClient({
								origin: "https://public-synthetic.invalid",
								clock: () => f.now,
								readCurrentTrust: async () => f.trust,
								requestSigner: signer,
								transport,
							})
						: new ExecutionControlMetadataClient({
								origin: "https://public-synthetic.invalid",
								clock: () => f.now,
								monotonic: () => 0,
								readCurrentTrust: async () => f.trust,
								signer,
								transport,
							});
				const run = () =>
					client instanceof ExecutionProofClient
						? client.request("initial-admission", f.proofSubject)
						: client.read(
								f.metadataSubject,
								f.contentHash,
								"public-synthetic-read",
							);
				return { signer, transport, client, run, reads: () => reads };
			}
			it("does not read the key eagerly or while serializing, and freezes public identity", async () => {
				const f = setup();
				expect(f.reads()).toBe(0);
				expect(JSON.stringify(f.client)).not.toContain("PRIVATE KEY");
				expect(f.reads()).toBe(0);
				f.signer.issuerId = "forged-issuer";
				f.signer.keyId = "forged-key";
				f.signer.keyRevision = 999;
				f.signer.registryRevision = 999;
				await expect(f.run()).resolves.toBeDefined();
				expect(f.reads()).toBe(1);
				expect(f.transport).toHaveBeenCalledTimes(1);
			});
			it("reads the original getter receiver live and rejects revocation before dispatch", async () => {
				const f = setup();
				f.signer.live = false;
				await expect(f.run()).rejects.toThrow();
				expect(f.reads()).toBe(1);
				expect(f.transport).not.toHaveBeenCalled();
			});
		},
	);
	it.each(kinds)(
		"%s preserves the existing bare custom transport receiver",
		customTransportReceiver,
	);
	it(
		"registration metadata redirect retains read-only unavailable classification",
		registrationMetadataRedirectRemainsUnavailable,
	);
	redirectDisposalTests();
}
nodeClientTransportTests();
