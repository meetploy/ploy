import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	readScopedRequestSignerContext,
	signScopedExecutionRequest,
	loadScopedExecutionRequestSigner,
} from "./execution-request-signer-bindings.js";

import type { RequestSignerBinding } from "@meetploy/sandbox-core/request-signer-bindings";

const META = "PLOY_EXECUTION_REQUEST_SIGNER_BINDINGS_JSON",
	KEYS = "PLOY_EXECUTION_REQUEST_SIGNERS_JSON",
	FAIL = "REQUEST_SIGNER_BINDING_UNAVAILABLE";
function fixture() {
	const pair = generateKeyPairSync("ed25519"),
		pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
	const scope = {
		organizationId: "org",
		projectId: "project",
		trustedBackendOwnerId: "owner",
		backendPrincipalId: "backend",
		backendDeploymentId: "deployment",
	};
	const binding: RequestSignerBinding = {
		bindingId: "binding",
		bindingRevision: 1,
		requestPrivateKeyRef: "private-ref",
		scope,
		key: {
			issuerId: "platform",
			issuerRevision: 1,
			keyId: "request",
			keyRevision: 1,
			registryRevision: 1,
			role: "platform-request",
			publicKeySha256: createHash("sha256")
				.update(pair.publicKey.export({ type: "spki", format: "der" }))
				.digest("hex"),
			organizationId: scope.organizationId,
			projectId: scope.projectId,
			backendDeploymentId: scope.backendDeploymentId,
			delegationHash: "b".repeat(64),
			status: "active",
		},
	};
	return {
		binding,
		pem,
		pair,
		selector: {
			organizationId: scope.organizationId,
			projectId: scope.projectId,
		},
		payload: Buffer.from("PUBLIC-REQUEST"),
	};
}
function configure(f: ReturnType<typeof fixture>, bindings = [f.binding]) {
	process.env[META] = JSON.stringify({ version: 1, bindings });
	process.env[KEYS] = JSON.stringify({
		[f.binding.requestPrivateKeyRef]: f.pem,
	});
}
function registerRequestSignerBindingTests() {
	let saved: Record<string, string | undefined>, f: ReturnType<typeof fixture>;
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
	it("reports actual Ed25519 public context without private bytes", () => {
		const context = readScopedRequestSignerContext(f.selector);
		expect(context.scope).toEqual(f.binding.scope);
		expect(context.key).toEqual(f.binding.key);
		expect(context.bindingId).toBe(f.binding.bindingId);
		expect(context.bindingRevision).toBe(1);
		expect(context.observedAt).toBeGreaterThan(0);
		expect(JSON.stringify(context)).not.toContain("PRIVATE KEY");
	});
	it("signs the actual payload using the verified scoped key", () => {
		const context = readScopedRequestSignerContext(f.selector);
		const signature = signScopedExecutionRequest(context, f.payload);
		expect(verify(null, f.payload, f.pair.publicKey, signature)).toBe(true);
		expect(
			verify(null, Buffer.from("changed"), f.pair.publicKey, signature),
		).toBe(false);
	});
	it("keeps internal legacy material out of JSON and inspection", () => {
		const context = readScopedRequestSignerContext(f.selector),
			loaded = loadScopedExecutionRequestSigner(context);
		expect(loaded.privateKey).toBe(f.pem);
		expect(JSON.stringify(loaded)).not.toContain("PRIVATE KEY");
		expect(inspect(loaded)).not.toContain("PRIVATE KEY");
	});
	for (const name of [META, KEYS]) {
		it("fails closed without " + name, () => {
			Reflect.deleteProperty(process.env, name);
			expect(() => readScopedRequestSignerContext(f.selector)).toThrow(FAIL);
		});
	}
	it("rejects a legacy private map as scope authority", () => {
		Reflect.deleteProperty(process.env, META);
		expect(() => loadScopedExecutionRequestSigner({ ...f.binding })).toThrow(
			FAIL,
		);
	});
	it("rejects silently replaced private material", () => {
		const context = readScopedRequestSignerContext(f.selector);
		process.env[KEYS] = JSON.stringify({
			[f.binding.requestPrivateKeyRef]: fixture().pem,
		});
		expect(() => signScopedExecutionRequest(context, f.payload)).toThrow(FAIL);
	});
	it("rejects another algorithm even if its DER hash matches", () => {
		const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
		f.pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		f.binding.key.publicKeySha256 = createHash("sha256")
			.update(pair.publicKey.export({ type: "spki", format: "der" }))
			.digest("hex");
		configure(f);
		expect(() => readScopedRequestSignerContext(f.selector)).toThrow(FAIL);
	});
	it("does not read inherited secret references", () => {
		f.binding.requestPrivateKeyRef = "toString";
		configure(f);
		process.env[KEYS] = "{}";
		expect(() => readScopedRequestSignerContext(f.selector)).toThrow(FAIL);
	});
	it("rejects duplicate binding IDs", () => {
		configure(f, [f.binding, structuredClone(f.binding)]);
		expect(() => readScopedRequestSignerContext(f.selector)).toThrow(FAIL);
	});
	it("rejects ambiguous selectors instead of taking the first binding", () => {
		const other = structuredClone(f.binding);
		other.bindingId = "other";
		configure(f, [f.binding, other]);
		expect(() => readScopedRequestSignerContext(f.selector)).toThrow(FAIL);
		expect(
			readScopedRequestSignerContext({ ...f.selector, bindingId: "other" })
				.bindingId,
		).toBe("other");
	});
	it("observes revocation on every fresh signing operation", () => {
		const context = readScopedRequestSignerContext(f.selector);
		f.binding.key.status = "revoked";
		configure(f);
		expect(() => signScopedExecutionRequest(context, f.payload)).toThrow(FAIL);
		expect(() => loadScopedExecutionRequestSigner(context)).toThrow(FAIL);
		expect(() => readScopedRequestSignerContext(f.selector)).toThrow(FAIL);
	});
	for (const field of [
		"organizationId",
		"projectId",
		"trustedBackendOwnerId",
		"backendPrincipalId",
		"backendDeploymentId",
	] as const) {
		it("rejects another expected " + field, () => {
			const context = readScopedRequestSignerContext(f.selector);
			context.scope[field] = "other";
			expect(() => signScopedExecutionRequest(context, f.payload)).toThrow(
				FAIL,
			);
		});
	}
	for (const field of [
		"issuerId",
		"keyId",
		"delegationHash",
		"publicKeySha256",
	] as const) {
		it("rejects another expected key " + field, () => {
			const context = readScopedRequestSignerContext(f.selector);
			context.key[field] =
				field.endsWith("Hash") || field === "publicKeySha256"
					? "f".repeat(64)
					: "other";
			expect(() => signScopedExecutionRequest(context, f.payload)).toThrow(
				FAIL,
			);
		});
	}
	for (const field of [
		"issuerRevision",
		"keyRevision",
		"registryRevision",
	] as const) {
		it("rejects another expected key " + field, () => {
			const context = readScopedRequestSignerContext(f.selector);
			context.key[field]++;
			expect(() => signScopedExecutionRequest(context, f.payload)).toThrow(
				FAIL,
			);
		});
	}
	it("rejects another reference even if it holds the same key", () => {
		const context = readScopedRequestSignerContext(f.selector);
		process.env[KEYS] = JSON.stringify({
			"private-ref": f.pem,
			"other-ref": f.pem,
		});
		context.requestPrivateKeyRef = "other-ref";
		expect(() => signScopedExecutionRequest(context, f.payload)).toThrow(FAIL);
	});
	it("rejects another binding revision", () => {
		const context = readScopedRequestSignerContext(f.selector);
		context.bindingRevision++;
		expect(() => signScopedExecutionRequest(context, f.payload)).toThrow(FAIL);
	});
	it("rejects inconsistent config and public identity scope", () => {
		f.binding.key.projectId = "other";
		configure(f);
		expect(() => readScopedRequestSignerContext(f.selector)).toThrow(FAIL);
	});
	it("redacts malformed config and private material", () => {
		process.env[META] = "BROKEN PUBLIC-MARKER " + f.pem;
		try {
			readScopedRequestSignerContext(f.selector);
			throw Error("missing rejection");
		} catch (error) {
			expect((error as Error).message).toBe(FAIL);
			expect(inspect(error)).not.toContain("PRIVATE KEY");
			expect(inspect(error)).not.toContain("PUBLIC-MARKER");
		}
	});
	it("rejects oversize config before parsing", () => {
		process.env[META] = " ".repeat(262145);
		expect(() => readScopedRequestSignerContext(f.selector)).toThrow(FAIL);
	});
	it("rejects empty and oversize signing payloads", () => {
		const context = readScopedRequestSignerContext(f.selector);
		expect(() => signScopedExecutionRequest(context, Buffer.alloc(0))).toThrow(
			FAIL,
		);
		expect(() =>
			signScopedExecutionRequest(context, Buffer.alloc(262145)),
		).toThrow(FAIL);
	});
}
describe(
	"closed scoped request signer bindings",
	registerRequestSignerBindingTests,
);
