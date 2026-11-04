import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";

describe("profile-free execution authority", () => {
	it("uses RFC8785 property ordering and domain-separated hashes", () => {
		expect(executionCanonicalHash("parent", { b: 2, a: 1 })).toBe(
			executionCanonicalHash("parent", { a: 1, b: 2 }),
		);
		expect(executionCanonicalHash("parent", { a: 1 })).not.toBe(
			executionCanonicalHash("attempt", { a: 1 }),
		);
		expect(() => executionCanonicalHash("parent", { n: NaN })).toThrow();
	});

	it.each([
		'{"scope":{"task":"a","task":"b"}}',
		'{"a":1,"a":2}',
		'{"a":1,}',
		'{/*comment*/"a":1}',
		'{"n":9007199254740992}',
		'{"n":1e400}',
		'{"text":"\\ud800"}',
	])("rejects ambiguous/non-I-JSON request %s", (raw) => {
		expect(() => parseExecutionJson(raw)).toThrow();
	});

	it("verifies real Ed25519 signatures without accepting another key or changed bytes", () => {
		const pair = generateKeyPairSync("ed25519");
		const other = generateKeyPairSync("ed25519");
		const body = {
			purpose: "execution-recovery",
			nonce: "fixture",
			revision: 1,
		};
		const signature = sign(
			null,
			executionSignedBytes(body),
			pair.privateKey,
		).toString("base64url");
		const key = pair.publicKey
			.export({ type: "spki", format: "pem" })
			.toString();
		expect(verifyExecutionSignature(body, signature, key)).toBe(true);
		expect(
			verifyExecutionSignature(
				{ ...body, purpose: "terminal" },
				signature,
				key,
			),
		).toBe(false);
		expect(
			verifyExecutionSignature(
				body,
				signature,
				other.publicKey.export({ type: "spki", format: "pem" }).toString(),
			),
		).toBe(false);
		expect(verifyExecutionSignature(body, "invalid", key)).toBe(false);
	});

	it("rejects oversized/deep bodies before producing a value", () => {
		expect(() =>
			parseExecutionJson(JSON.stringify({ text: "a".repeat(1100000) })),
		).toThrow();
		expect(() =>
			parseExecutionJson("[".repeat(33) + "0" + "]".repeat(33)),
		).toThrow();
	});
});
describe("execution canonicalization adversarial boundaries", () => {
	it("uses UTF16/JCS ordering rather than locale or Unicode-codepoint ordering", () => {
		expect(
			executionSignedBytes({ "\ue000": 1, "😀": 2, ä: 3, a: 4, Z: 5 }).toString(
				"utf8",
			),
		).toBe('{"Z":5,"a":4,"ä":3,"😀":2,"\ue000":1}');
		expect(
			executionSignedBytes({ z: 1e30, a: -0, b: 4.5 }).toString("utf8"),
		).toBe('{"a":0,"b":4.5,"z":1e+30}');
	});

	it("rejects escaped duplicate keys and trailing top-level values", () => {
		expect(() => parseExecutionJson('{"a":1,"\\u0061":2}')).toThrow();
		expect(() => parseExecutionJson("{} {}")).toThrow();
		expect(() =>
			parseExecutionJson('{"nested":{"\\u0061":1,"a":2}}'),
		).toThrow();
	});

	it("does not invoke accessors/toJSON or hash values JSON would silently discard", () => {
		let reads = 0;
		const accessor = Object.defineProperty({}, "secret", {
			enumerable: true,
			get() {
				reads++;
				return "private";
			},
		});
		for (const value of [
			accessor,
			{ value: undefined },
			{ value: 1n },
			new Map(),
			new Date(),
			{ toJSON: () => "altered" },
		]) {
			expect(() => executionSignedBytes(value)).toThrow();
		}
		expect(reads).toBe(0);
		expect(() =>
			executionSignedBytes({ [Symbol("hidden")]: "value" }),
		).toThrow();
	});

	it("rejects padded/noncanonical signatures and non-Ed25519 public keys", () => {
		const pair = generateKeyPairSync("ed25519");
		const wrongAlgorithm = generateKeyPairSync("ec", {
			namedCurve: "prime256v1",
		});
		const value = { domain: "fixture", nonce: "exact" };
		const signature = sign(
			null,
			executionSignedBytes(value),
			pair.privateKey,
		).toString("base64url");
		const key = pair.publicKey
			.export({ type: "spki", format: "pem" })
			.toString();
		expect(verifyExecutionSignature(value, signature + "=", key)).toBe(false);
		expect(
			verifyExecutionSignature(
				value,
				signature,
				wrongAlgorithm.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
			),
		).toBe(false);
		expect(verifyExecutionSignature(value, signature, "invalid")).toBe(false);
	});
});
describe("execution array and prototype safety", () => {
	it("does not invoke array getters or toJSON and rejects sparse arrays", () => {
		let reads = 0;
		const getter = Object.defineProperty([0], "0", {
			enumerable: true,
			get() {
				reads++;
				return "secret";
			},
		});
		const withToJson = Object.assign([1], { toJSON: () => "changed" });
		for (const value of [
			getter,
			withToJson,
			Array(1),
			Object.assign([1], { extra: true }),
		]) {
			expect(() => executionSignedBytes(value)).toThrow();
		}
		expect(reads).toBe(0);
	});
	it("preserves explicit prototype-looking JSON keys without changing prototypes", () => {
		const value = parseExecutionJson(
			'{"__proto__":{"polluted":true},"constructor":"literal"}',
		);
		expect(executionSignedBytes(value).toString("utf8")).toBe(
			'{"__proto__":{"polluted":true},"constructor":"literal"}',
		);
		expect(Reflect.get(Object.prototype, "polluted")).toBeUndefined();
	});
});
it("matches the public cross-repo JCS/hash/Ed25519 interoperability vector", () => {
	const vector = JSON.parse(
		readFileSync(
			new URL("./execution-authority.vectors.json", import.meta.url),
			"utf8",
		),
	) as {
		body: Record<string, unknown>;
		canonicalUtf8: string;
		proofRequestHash: string;
		publicKey: string;
		signature: string;
	};
	expect(executionSignedBytes(vector.body).toString("utf8")).toBe(
		vector.canonicalUtf8,
	);
	expect(executionCanonicalHash("proof-request", vector.body)).toBe(
		vector.proofRequestHash,
	);
	expect(
		verifyExecutionSignature(vector.body, vector.signature, vector.publicKey),
	).toBe(true);
});
