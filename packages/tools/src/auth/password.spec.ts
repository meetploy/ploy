import { pbkdf2Sync, scryptSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
	hashPassword,
	normalizeImportedPasswordHash,
	verifyPassword,
} from "./password.js";

const password = "migration-ｐａｓｓword";
const salt = "00112233445566778899aabbccddeeff";
const key = scryptSync(password.normalize("NFKC"), salt, 64, {
	N: 16384,
	r: 16,
	p: 1,
	maxmem: 64 * 1024 * 1024,
});
const betterAuthHash = `${salt}:${key.toString("hex")}`;

function tagged(N: number, r: number, p: number): string {
	return `scrypt$${N}$${r}$${p}$${Buffer.from(salt).toString("base64url")}$${key.toString("base64url")}`;
}

describe("imported password hashes", () => {
	it("converts Better Auth salt as UTF-8 and preserves its parameters", async () => {
		const converted = normalizeImportedPasswordHash(
			betterAuthHash,
			"better-auth",
		);
		expect(converted).toBe(tagged(16384, 16, 1));
		expect(await verifyPassword(password, converted)).toEqual({
			valid: true,
			needsRehash: true,
		});
		expect(
			await verifyPassword(password.normalize("NFKC"), converted),
		).toMatchObject({ valid: true });
		expect(await verifyPassword("wrong", converted)).toEqual({
			valid: false,
			needsRehash: false,
		});
	});

	it("requires an explicit format instead of confusing Better Auth with PBKDF2", async () => {
		expect(() => normalizeImportedPasswordHash(betterAuthHash)).toThrow(
			"Invalid imported password hash",
		);
		expect(await verifyPassword(password, betterAuthHash)).toEqual({
			valid: false,
			needsRehash: false,
		});
		const legacy = `${salt}:${pbkdf2Sync(password, salt, 100000, 64, "sha512").toString("hex")}`;
		expect(await verifyPassword(password, legacy)).toEqual({
			valid: true,
			needsRehash: true,
		});
	});

	it("keeps the OWASP default for newly set passwords", async () => {
		const value = await hashPassword(password);
		expect(value).toMatch(/^scrypt\$16384\$8\$5\$/);
		expect(normalizeImportedPasswordHash(value)).toBe(value);
		expect(await verifyPassword(password, value)).toEqual({
			valid: true,
			needsRehash: false,
		});
	});

	it("accepts supported encoded parameters rather than replacing them with defaults", async () => {
		const value = tagged(16384, 16, 1);
		expect(normalizeImportedPasswordHash(value)).toBe(value);
		expect(normalizeImportedPasswordHash(tagged(32768, 8, 3))).toBe(
			tagged(32768, 8, 3),
		);
	});

	it.each([
		"",
		"bcrypt$unsupported",
		`${salt}:invalid`,
		`${salt}:${"a".repeat(127)}`,
	])("rejects malformed Better Auth hashes", (value) => {
		expect(() => normalizeImportedPasswordHash(value, "better-auth")).toThrow(
			"Invalid imported password hash",
		);
	});

	it.each([
		tagged(3, 8, 5),
		tagged(16384, 0, 5),
		tagged(16384, 8, 0),
		tagged(131072, 8, 1),
		tagged(16384, 8, 100000),
		tagged(16384, 8, 5) + "$extra",
		tagged(16384, 8, 5).replace("$16384$", "$1.6384e4$"),
		tagged(16384, 8, 5).replace("$16384$", "$9007199254740992$"),
		`scrypt$16384$8$5$YWJj$${key.toString("base64url")}`,
		`scrypt$16384$8$5$${Buffer.from(salt).toString("base64url")}$YWJj`,
		tagged(16384, 8, 5) + "=",
	])(
		"rejects invalid or excessive work before any password verification",
		(value) => {
			expect(() => normalizeImportedPasswordHash(value)).toThrow(
				"Invalid imported password hash",
			);
		},
	);
});
