import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign,
	verify,
} from "node:crypto";
import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestSignerBindingSchema } from "@meetploy/sandbox-core/request-signer-bindings";
import { resourceOwnerIssuerFixture } from "@meetploy/sandbox-core/testing/resource-owner";

import { platformSigner } from "./execution-registration.js";
import { scopedRequestSignerForIssuer } from "./execution-request-signer-issuer.js";

vi.mock("@meetploy/db", () => ({
	db: {},
	ProjectStatus: { DELETED: "deleted" },
}));
vi.mock("./execution-ledger-store.js", () => ({ executionLedgerStore: {} }));
const META = "PLOY_EXECUTION_REQUEST_SIGNER_BINDINGS_JSON",
	KEYS = "PLOY_EXECUTION_REQUEST_SIGNERS_JSON";
function fixture() {
	const { issuer } = resourceOwnerIssuerFixture();
	const privateKey = createPrivateKey({
		key: Buffer.concat([
			Buffer.from("302e020100300506032b657004220420", "hex"),
			Buffer.alloc(32, 0x23),
		]),
		format: "der",
		type: "pkcs8",
	});
	const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
	const key = issuer.publicMetadata.keys.find(
		(key) => key.role === "platform-request",
	)!;
	const { publicKey, ...identity } = key;
	const binding = requestSignerBindingSchema.parse({
		bindingId: "PUBLIC-binding",
		bindingRevision: 1,
		requestPrivateKeyRef: issuer.publicMetadata.requestPrivateKeyRef,
		scope: {
			organizationId: issuer.organizationId,
			projectId: issuer.projectId,
			trustedBackendOwnerId: issuer.trustedBackendOwnerId,
			backendPrincipalId: issuer.backendPrincipalId,
			backendDeploymentId: issuer.backendDeploymentId,
		},
		key: {
			...identity,
			publicKeySha256: createHash("sha256")
				.update(
					createPublicKey(publicKey).export({ type: "spki", format: "der" }),
				)
				.digest("hex"),
		},
	});
	return { issuer, pem, privateKey, key, binding };
}
function configure(f: ReturnType<typeof fixture>) {
	process.env[META] = JSON.stringify({ version: 1, bindings: [f.binding] });
	process.env[KEYS] = JSON.stringify({
		[f.binding.requestPrivateKeyRef]: f.pem,
	});
}
function registerIssuerSignerTests() {
	let f: ReturnType<typeof fixture>, saved: Record<string, string | undefined>;
	beforeEach(() => {
		saved = { [META]: process.env[META], [KEYS]: process.env[KEYS] };
		f = fixture();
		configure(f);
	});
	afterEach(() => {
		for (const name of [META, KEYS]) {
			if (saved[name] === undefined) {
				Reflect.deleteProperty(process.env, name);
			} else {
				process.env[name] = saved[name];
			}
		}
	});
	it("default growth authenticates the actual scoped key and signs correctly", async () => {
		const signer = await platformSigner(f.issuer);
		expect(signer).not.toBeNull();
		const payload = Buffer.from("PUBLIC-QUERY");
		expect(
			verify(
				null,
				payload,
				f.key.publicKey,
				sign(null, payload, signer!.privateKey),
			),
		).toBe(true);
		expect(signer!.issuerId).toBe(f.key.issuerId);
		expect(signer!.keyId).toBe(f.key.keyId);
	});
	it("private material is nonenumerable, redacted and metadata is immutable", async () => {
		const signer = await platformSigner(f.issuer);
		expect(signer).not.toBeNull();
		expect(Object.keys(signer!)).not.toContain("privateKey");
		expect(JSON.stringify(signer)).not.toContain("PRIVATE KEY");
		expect(inspect(signer)).not.toContain("PRIVATE KEY");
		expect(Object.isFrozen(signer)).toBe(true);
	});
	it("growth fails closed with only the legacy key map", async () => {
		Reflect.deleteProperty(process.env, META);
		expect(await platformSigner(f.issuer)).toBeNull();
	});
	it("cleanup preserves original authentication without fresh growth metadata", async () => {
		Reflect.deleteProperty(process.env, META);
		const signer = await platformSigner(f.issuer, "cleanup");
		expect(signer).not.toBeNull();
		expect(signer!.privateKey).toBe(f.pem);
		expect(JSON.stringify(signer)).not.toContain("PRIVATE KEY");
	});
	it("cleanup is independent of malformed or revoked growth bindings", async () => {
		process.env[META] = "PUBLIC-invalid-json";
		expect((await platformSigner(f.issuer, "cleanup"))!.privateKey).toBe(f.pem);
		f.binding.key.status = "revoked";
		configure(f);
		expect((await platformSigner(f.issuer, "cleanup"))!.privateKey).toBe(f.pem);
		expect(await platformSigner(f.issuer)).toBeNull();
	});
	it("revocation after signer creation denies private material at the actual signing point", async () => {
		const signer = await platformSigner(f.issuer);
		expect(signer).not.toBeNull();
		f.binding.key.status = "revoked";
		configure(f);
		expect(() => signer!.privateKey).toThrow(
			"REQUEST_SIGNER_BINDING_UNAVAILABLE",
		);
	});
	it("a server key replacement after signer creation is not silently adopted", async () => {
		const signer = await platformSigner(f.issuer);
		const other = generateKeyPairSync("ed25519")
			.privateKey.export({ type: "pkcs8", format: "pem" })
			.toString();
		process.env[KEYS] = JSON.stringify({
			[f.binding.requestPrivateKeyRef]: other,
		});
		expect(() => signer!.privateKey).toThrow(
			"REQUEST_SIGNER_BINDING_UNAVAILABLE",
		);
	});
	it("changed server scope after creation denies private material", async () => {
		const signer = await platformSigner(f.issuer);
		f.binding.scope.backendPrincipalId = "other-principal";
		configure(f);
		expect(() => signer!.privateKey).toThrow(
			"REQUEST_SIGNER_BINDING_UNAVAILABLE",
		);
	});
	it("cleanup also rejects private material changed after the original signer was loaded", async () => {
		Reflect.deleteProperty(process.env, META);
		const signer = await platformSigner(f.issuer, "cleanup");
		process.env[KEYS] = "{}";
		expect(() => signer!.privateKey).toThrow(
			"REQUEST_SIGNER_BINDING_UNAVAILABLE",
		);
	});
	it("metadata and material mismatch denies both intents without leaking the private key", async () => {
		process.env[KEYS] = JSON.stringify({
			[f.binding.requestPrivateKeyRef]: generateKeyPairSync("ed25519")
				.privateKey.export({ type: "pkcs8", format: "pem" })
				.toString(),
		});
		expect(await platformSigner(f.issuer)).toBeNull();
		expect(await platformSigner(f.issuer, "cleanup")).toBeNull();
		expect(() => scopedRequestSignerForIssuer(f.issuer)).toThrow(
			"REQUEST_SIGNER_BINDING_UNAVAILABLE",
		);
	});
	it("a public key is not treated as private cleanup material", async () => {
		process.env[KEYS] = JSON.stringify({
			[f.binding.requestPrivateKeyRef]: f.key.publicKey,
		});
		expect(await platformSigner(f.issuer, "cleanup")).toBeNull();
	});
	it("an invalid internal intent cannot select the cleanup bypass", async () => {
		expect(await platformSigner(f.issuer, "other" as never)).toBeNull();
	});
	it("a missing selected public key is not inferred from private material", async () => {
		f.issuer.publicMetadata.requestKeyId = "missing";
		expect(await platformSigner(f.issuer)).toBeNull();
		expect(await platformSigner(f.issuer, "cleanup")).toBeNull();
	});
	it("ambiguous selected public keys are rejected for either intent", async () => {
		f.issuer.publicMetadata.keys.push(structuredClone(f.key));
		expect(await platformSigner(f.issuer)).toBeNull();
		expect(await platformSigner(f.issuer, "cleanup")).toBeNull();
	});
}
describe(
	"current issuer signing and original cleanup",
	registerIssuerSignerTests,
);
