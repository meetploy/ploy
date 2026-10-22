import { randomBytes } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
	decryptSecret,
	encryptSecret,
	isEncryptedSecret,
	reencryptSecret,
	secretEncryptionContexts,
	secretNeedsReencryption,
	validateEncryptionKey,
} from "./schema.js";

const originalEncryptionKey = process.env.ENCRYPTION_KEY;
const originalNodeEnv = process.env.NODE_ENV;
const keyA = randomBytes(32).toString("base64");
const keyB = randomBytes(32).toString("base64");
const context = secretEncryptionContexts.environmentVariableValue;

beforeEach(() => {
	process.env.ENCRYPTION_KEY = keyA;
	process.env.NODE_ENV = "test";
});

afterEach(() => {
	if (originalEncryptionKey === undefined) {
		delete process.env.ENCRYPTION_KEY;
	} else {
		process.env.ENCRYPTION_KEY = originalEncryptionKey;
	}
	process.env.NODE_ENV = originalNodeEnv;
});

describe("secret envelope encryption", () => {
	test("round-trips with a random data key and IV", () => {
		const first = encryptSecret("very secret", context);
		const second = encryptSecret("very secret", context);

		expect(first).not.toBe(second);
		expect(first).not.toContain("very secret");
		expect(isEncryptedSecret(first)).toBe(true);
		expect(decryptSecret(first, context)).toBe("very secret");
	});

	test("binds ciphertext to its database column", () => {
		const encrypted = encryptSecret("token", context);

		expect(() =>
			decryptSecret(encrypted, secretEncryptionContexts.accountAccessToken),
		).toThrow(/authentication failed/);
	});

	test("rejects tampered ciphertext without a plaintext fallback", () => {
		const parts = encryptSecret("token", context).split(":");
		parts[7] = `${parts[7].startsWith("A") ? "B" : "A"}${parts[7].slice(1)}`;

		expect(() => decryptSecret(parts.join(":"), context)).toThrow(
			/authentication failed/,
		);
	});

	test("reads legacy plaintext for the startup backfill", () => {
		expect(decryptSecret("legacy plaintext", context)).toBe("legacy plaintext");
		expect(secretNeedsReencryption("legacy plaintext")).toBe(true);
	});

	test("supports newest-first key rotation", () => {
		const oldCiphertext = encryptSecret("token", context);
		process.env.ENCRYPTION_KEY = `${keyB},${keyA}`;

		expect(decryptSecret(oldCiphertext, context)).toBe("token");
		expect(secretNeedsReencryption(oldCiphertext)).toBe(true);

		const rotated = reencryptSecret(oldCiphertext, context);
		process.env.ENCRYPTION_KEY = keyB;
		expect(decryptSecret(rotated, context)).toBe("token");
		expect(secretNeedsReencryption(rotated)).toBe(false);
	});

	test("requires a sufficiently long key in production", () => {
		process.env.NODE_ENV = "production";
		delete process.env.ENCRYPTION_KEY;
		expect(validateEncryptionKey).toThrow(/must be set in production/);

		process.env.ENCRYPTION_KEY = "too-short";
		expect(validateEncryptionKey).toThrow(/at least 32 bytes/);
	});
});
