import { pbkdf2, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/**
 * scrypt parameters, one of the OWASP Password Storage Cheat Sheet minimums
 * (N=2^14, r=8, p=5). Memory per hash is 128 * N * r = 16 MiB.
 */
export const SCRYPT_PARAMS = { N: 16384, r: 8, p: 5 } as const;
const SCRYPT_KEY_LENGTH = 64;
const SALT_BYTES = 16;
const SCRYPT_MAX_MEMORY = 64 * 1024 * 1024;

const LEGACY_PBKDF2_ITERATIONS = 100_000;
const LEGACY_PBKDF2_KEY_LENGTH = 64;

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

function deriveScrypt(
	password: string,
	salt: Buffer,
	params: { N: number; r: number; p: number },
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(
			password.normalize("NFKC"),
			salt,
			SCRYPT_KEY_LENGTH,
			{ ...params, maxmem: SCRYPT_MAX_MEMORY },
			(error, key) => {
				if (error) {
					reject(error);
					return;
				}
				resolve(key);
			},
		);
	});
}

function deriveLegacyPbkdf2(password: string, salt: string): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		pbkdf2(
			password,
			salt,
			LEGACY_PBKDF2_ITERATIONS,
			LEGACY_PBKDF2_KEY_LENGTH,
			"sha512",
			(error, key) => {
				if (error) {
					reject(error);
					return;
				}
				resolve(key);
			},
		);
	});
}

/**
 * Hash a password with scrypt. Format:
 * `scrypt$<N>$<r>$<p>$<salt base64url>$<hash base64url>`
 */
export async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(SALT_BYTES);
	const key = await deriveScrypt(password, salt, SCRYPT_PARAMS);
	const { N, r, p } = SCRYPT_PARAMS;
	return `scrypt$${N}$${r}$${p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export interface PasswordVerification {
	valid: boolean;
	/** True when the hash uses an older algorithm or weaker parameters. */
	needsRehash: boolean;
}

/**
 * Verify a password against a stored hash. Accepts the current scrypt format
 * and the legacy `saltHex:hashHex` PBKDF2-SHA512 (100k iterations) format, so
 * accounts created before the scrypt migration keep working and are upgraded
 * on their next successful sign-in.
 */
export async function verifyPassword(
	password: string,
	storedHash: string | null | undefined,
): Promise<PasswordVerification> {
	if (!storedHash) {
		return { valid: false, needsRehash: false };
	}

	if (storedHash.startsWith("scrypt$")) {
		const [, n, r, p, saltPart, hashPart] = storedHash.split("$");
		const params = { N: Number(n), r: Number(r), p: Number(p) };
		if (
			!saltPart ||
			!hashPart ||
			!Number.isInteger(params.N) ||
			!Number.isInteger(params.r) ||
			!Number.isInteger(params.p)
		) {
			return { valid: false, needsRehash: false };
		}
		const expected = Buffer.from(hashPart, "base64url");
		const actual = await deriveScrypt(
			password,
			Buffer.from(saltPart, "base64url"),
			params,
		);
		const valid =
			expected.length === actual.length && timingSafeEqual(expected, actual);
		return {
			valid,
			needsRehash:
				valid &&
				(params.N < SCRYPT_PARAMS.N ||
					params.r < SCRYPT_PARAMS.r ||
					params.p < SCRYPT_PARAMS.p),
		};
	}

	const [salt, hash] = storedHash.split(":");
	if (!salt || !hash) {
		return { valid: false, needsRehash: false };
	}
	const expected = Buffer.from(hash, "hex");
	const actual = await deriveLegacyPbkdf2(password, salt);
	const valid =
		expected.length === actual.length && timingSafeEqual(expected, actual);
	return { valid, needsRehash: valid };
}

let dummyHash: Promise<string> | undefined;

/**
 * Burn the same work as a real verification so a missing account and a wrong
 * password take the same time.
 */
export async function verifyDummyPassword(password: string): Promise<void> {
	dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
	await verifyPassword(password, await dummyHash);
}

export function validatePasswordStrength(password: string): string | null {
	if (password.length < MIN_PASSWORD_LENGTH) {
		return `Password must be at least ${MIN_PASSWORD_LENGTH} characters long`;
	}
	if (password.length > MAX_PASSWORD_LENGTH) {
		return `Password must be at most ${MAX_PASSWORD_LENGTH} characters long`;
	}
	return null;
}

export function validateEmail(email: string): string | null {
	if (email.length > 254) {
		return "Email must be at most 254 characters long";
	}
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
		return "Invalid email format";
	}
	return null;
}

export function normalizeEmail(email: string): string {
	return email.trim().toLowerCase();
}
/**
 * Validate an admin-supplied hash without deriving a key. Better Auth's native
 * `saltHex:keyHex` is ambiguous with legacy Ploy PBKDF2, so that source must be
 * explicit. Imported scrypt parameters must fit 64 MiB and at most four times
 * the default N*r*p work; verification still uses the stored parameters.
 */
export function normalizeImportedPasswordHash(
	value: string,
	format: "ploy" | "better-auth" = "ploy",
): string {
	if (format === "better-auth") {
		const match = /^([\da-f]{32}):([\da-f]{128})$/i.exec(value);
		if (!match) {
			throw new Error("Invalid imported password hash");
		}
		// Better Auth uses the hex salt string as UTF-8, not decoded hex bytes.
		const salt = Buffer.from(match[1], "utf8").toString("base64url");
		const key = Buffer.from(match[2], "hex").toString("base64url");
		return `scrypt$16384$16$1$${salt}$${key}`;
	}

	const parts = value.split("$");
	const [algorithm, n, r, p, saltPart, hashPart] = parts;
	const params = { N: Number(n), r: Number(r), p: Number(p) };
	const memory = 128 * params.r * (params.N + params.p + 2);
	const work = params.N * params.r * params.p;
	const maxWork = SCRYPT_PARAMS.N * SCRYPT_PARAMS.r * SCRYPT_PARAMS.p * 4;
	if (
		parts.length !== 6 ||
		algorithm !== "scrypt" ||
		![n, r, p].every((part) => /^[1-9]\d*$/.test(part ?? "")) ||
		!Object.values(params).every(Number.isSafeInteger) ||
		params.N < 2 ||
		!Number.isInteger(Math.log2(params.N)) ||
		memory > SCRYPT_MAX_MEMORY ||
		work > maxWork ||
		!saltPart ||
		!hashPart ||
		!/^[\w-]+$/.test(saltPart) ||
		!/^[\w-]+$/.test(hashPart)
	) {
		throw new Error("Invalid imported password hash");
	}
	const salt = Buffer.from(saltPart, "base64url");
	const key = Buffer.from(hashPart, "base64url");
	if (
		salt.length < SALT_BYTES ||
		salt.length > 64 ||
		key.length !== SCRYPT_KEY_LENGTH ||
		salt.toString("base64url") !== saltPart ||
		key.toString("base64url") !== hashPart
	) {
		throw new Error("Invalid imported password hash");
	}
	return value;
}
