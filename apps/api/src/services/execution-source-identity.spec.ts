import { createHash, createPublicKey } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resourceOwnerIssuerFixture } from "@meetploy/sandbox-core/testing/resource-owner";

import {
	executionSourceIdentitySchema,
	readExecutionSourceIdentity,
} from "./execution-source-identity.js";

const META = "PLOY_EXECUTION_SOURCE_OBSERVERS_JSON",
	CREDS = "PLOY_EXECUTION_SOURCE_OBSERVER_CREDENTIALS_JSON",
	FAIL = "EXECUTION_SOURCE_IDENTITY_UNAVAILABLE";
function fixture() {
	const { issuer } = resourceOwnerIssuerFixture();
	const scope = {
		organizationId: issuer.organizationId,
		projectId: issuer.projectId,
		issuerId: issuer.id,
		trustedBackendOwnerId: issuer.trustedBackendOwnerId,
		backendPrincipalId: issuer.backendPrincipalId,
		backendDeploymentId: issuer.backendDeploymentId,
	};
	const keys = issuer.publicMetadata.keys.map(({ publicKey, ...key }) => ({
		...key,
		publicKeySha256: createHash("sha256")
			.update(
				createPublicKey(publicKey).export({ type: "spki", format: "der" }),
			)
			.digest("hex"),
	}));
	const key = keys.find((key) => key.role === "backend-response")!;
	const identity = executionSourceIdentitySchema.parse({
		observedAt: Date.now(),
		currentHead: "c".repeat(64),
		policyRevision: 1,
		policyRevisionSource: "AuthorityControlState.revision",
		policyHash: "d".repeat(64),
		canonicalBackendOrigin: issuer.publicMetadata.backendOrigin,
		scope,
		issuerRevision: issuer.issuerRevision,
		keyRevision: issuer.keyRevision,
		delegationHash: issuer.publicMetadata.delegationHash,
		status: "active",
		keys,
		configuredBackendSigner: {
			issuerId: issuer.id,
			keyId: key.keyId,
			keyRevision: key.keyRevision,
			publicKeySha256: key.publicKeySha256,
		},
		unavailableFields: ["scope.certifiedResourceOwnerScopeHash"],
	});
	const binding = {
		scope,
		origin: issuer.publicMetadata.backendOrigin,
		credentialRef: "PUBLIC-reader-ref",
	};
	return { scope, identity, binding, token: "PUBLIC-scoped-read-token" };
}
function configure(f: ReturnType<typeof fixture>, bindings = [f.binding]) {
	process.env[META] = JSON.stringify({ version: 1, bindings });
	process.env[CREDS] = JSON.stringify({ [f.binding.credentialRef]: f.token });
}
function registerSourceIdentityTests() {
	let f: ReturnType<typeof fixture>, saved: Record<string, string | undefined>;
	const transport = vi.fn(
		async (
			_input: Parameters<typeof fetch>[0],
			_init?: Parameters<typeof fetch>[1],
		) =>
			new Response(JSON.stringify(f.identity), {
				headers: { "Content-Type": "application/json" },
			}),
	);
	beforeEach(() => {
		saved = { [META]: process.env[META], [CREDS]: process.env[CREDS] };
		f = fixture();
		configure(f);
		transport.mockClear();
		transport.mockImplementation(
			async () => new Response(JSON.stringify(f.identity)),
		);
		vi.stubGlobal("fetch", transport);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		for (const name of [META, CREDS]) {
			if (saved[name] === undefined) {
				Reflect.deleteProperty(process.env, name);
			} else {
				process.env[name] = saved[name];
			}
		}
	});
	it("reads actual identity with fixed HTTPS path and only the scoped server credential", async () => {
		const result = await readExecutionSourceIdentity(f.scope, f.binding.origin);
		expect(result).toEqual(f.identity);
		expect(transport).toHaveBeenCalledTimes(1);
		const [url, options] = transport.mock.calls[0];
		expect(String(url)).toBe(
			f.binding.origin + "/internal/maintainer/identity",
		);
		expect(options).toMatchObject({
			method: "GET",
			redirect: "error",
			credentials: "omit",
			cache: "no-store",
			headers: {
				Authorization: "Bearer " + f.token,
				Accept: "application/json",
			},
		});
		expect(options?.body).toBeUndefined();
		expect(options?.signal).toBeInstanceOf(AbortSignal);
	});
	for (const name of [META, CREDS]) {
		it("requires server " + name, async () => {
			Reflect.deleteProperty(process.env, name);
			await expect(
				readExecutionSourceIdentity(f.scope, f.binding.origin),
			).rejects.toThrow(FAIL);
			expect(transport).not.toHaveBeenCalled();
		});
	}
	it("rejects a caller-selected URL in the scope", async () => {
		await expect(
			readExecutionSourceIdentity(
				{ ...f.scope, url: "https://other.invalid" } as never,
				f.binding.origin,
			),
		).rejects.toThrow(FAIL);
		expect(transport).not.toHaveBeenCalled();
	});
	it("requires the actual backend origin to match the approved server binding", async () => {
		await expect(
			readExecutionSourceIdentity(f.scope, "https://other.invalid"),
		).rejects.toThrow(FAIL);
		expect(transport).not.toHaveBeenCalled();
	});
	it("rejects duplicate matching bindings", async () => {
		configure(f, [f.binding, structuredClone(f.binding)]);
		await expect(
			readExecutionSourceIdentity(f.scope, f.binding.origin),
		).rejects.toThrow(FAIL);
		expect(transport).not.toHaveBeenCalled();
	});
	it("does not use inherited credential references", async () => {
		f.binding.credentialRef = "toString";
		configure(f);
		process.env[CREDS] = "{}";
		await expect(
			readExecutionSourceIdentity(f.scope, f.binding.origin),
		).rejects.toThrow(FAIL);
		expect(transport).not.toHaveBeenCalled();
	});
	it("rejects non-HTTPS and origin credentials/path/query/hash before network", async () => {
		for (const origin of [
			"http://source.invalid",
			"https://user:pass@source.invalid",
			"https://source.invalid/path",
			"https://source.invalid/?x=1",
			"https://source.invalid/#fragment",
		]) {
			f.binding.origin = origin;
			configure(f);
			await expect(
				readExecutionSourceIdentity(f.scope, origin),
			).rejects.toThrow(FAIL);
		}
		expect(transport).not.toHaveBeenCalled();
	});
	for (const field of [
		"organizationId",
		"projectId",
		"issuerId",
		"trustedBackendOwnerId",
		"backendPrincipalId",
		"backendDeploymentId",
	] as const) {
		it("rejects returned identity from another " + field, async () => {
			f.identity.scope[field] = "other";
			await expect(
				readExecutionSourceIdentity(f.scope, f.binding.origin),
			).rejects.toThrow(FAIL);
		});
	}
	it("does not follow redirects or retry a failed Source", async () => {
		transport.mockImplementation(
			async () =>
				new Response(null, {
					status: 302,
					headers: { Location: "https://other.invalid" },
				}),
		);
		await expect(
			readExecutionSourceIdentity(f.scope, f.binding.origin),
		).rejects.toThrow(FAIL);
		expect(transport).toHaveBeenCalledTimes(1);
	});
	it("denies null/uninitialized state instead of bootstrapping it", async () => {
		transport.mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						...f.identity,
						currentHead: null,
						policyRevision: null,
						status: "unavailable",
					}),
				),
		);
		await expect(
			readExecutionSourceIdentity(f.scope, f.binding.origin),
		).rejects.toThrow(FAIL);
		expect(transport).toHaveBeenCalledTimes(1);
	});
	it("never accepts a Source-supplied Ploy ownership certificate", async () => {
		transport.mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						...f.identity,
						certifiedResourceOwnerScopeHash: "a".repeat(64),
					}),
				),
		);
		await expect(
			readExecutionSourceIdentity(f.scope, f.binding.origin),
		).rejects.toThrow(FAIL);
	});
	it("requires the configured actual Source signer to match the active public key", async () => {
		f.identity.configuredBackendSigner.publicKeySha256 = "f".repeat(64);
		await expect(
			readExecutionSourceIdentity(f.scope, f.binding.origin),
		).rejects.toThrow(FAIL);
	});
	it("rejects public keys for another project even when the outer identity matches", async () => {
		f.identity.keys[0].projectId = "other";
		await expect(
			readExecutionSourceIdentity(f.scope, f.binding.origin),
		).rejects.toThrow(FAIL);
	});
	it("rejects stale and future observations without re-stamping", async () => {
		for (const delta of [-10000, 3000]) {
			f.identity.observedAt = Date.now() + delta;
			await expect(
				readExecutionSourceIdentity(f.scope, f.binding.origin),
			).rejects.toThrow(FAIL);
		}
	});
	it("bounds the actual UTF8 response even if content-length lies", async () => {
		transport.mockImplementation(
			async () =>
				new Response(
					JSON.stringify({ ...f.identity, privateField: "ü".repeat(40000) }),
					{ headers: { "Content-Length": "1" } },
				),
		);
		await expect(
			readExecutionSourceIdentity(f.scope, f.binding.origin),
		).rejects.toThrow(FAIL);
	});
	it("denies a declared oversize body before parsing", async () => {
		transport.mockImplementation(
			async () =>
				new Response("PUBLIC", { headers: { "Content-Length": "65537" } }),
		);
		await expect(
			readExecutionSourceIdentity(f.scope, f.binding.origin),
		).rejects.toThrow(FAIL);
	});
	it("redacts configuration and credential failures", async () => {
		process.env[CREDS] = "PUBLIC-BROKEN " + f.token;
		await expect(
			readExecutionSourceIdentity(f.scope, f.binding.origin),
		).rejects.toThrow(new Error(FAIL));
		expect(transport).not.toHaveBeenCalled();
	});
}
describe(
	"concrete readonly Source identity observer",
	registerSourceIdentityTests,
);
