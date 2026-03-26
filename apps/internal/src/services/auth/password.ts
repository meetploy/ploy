import crypto from "node:crypto";

const SALT_LENGTH = 16;
const KEY_LENGTH = 64;
const ITERATIONS = 100000;
const DIGEST = "sha512";

/**
 * Hash a password using PBKDF2.
 * Returns a string in format: salt:hash
 */
export async function hashPassword(password: string): Promise<string> {
	return await new Promise((resolve, reject) => {
		const salt = crypto.randomBytes(SALT_LENGTH).toString("hex");

		crypto.pbkdf2(
			password,
			salt,
			ITERATIONS,
			KEY_LENGTH,
			DIGEST,
			(err, derivedKey) => {
				if (err) {
					reject(err);
					return;
				}
				resolve(`${salt}:${derivedKey.toString("hex")}`);
			},
		);
	});
}

/**
 * Verify a password against a stored hash.
 */
export async function verifyPassword(
	password: string,
	storedHash: string,
): Promise<boolean> {
	return await new Promise((resolve, reject) => {
		const [salt, hash] = storedHash.split(":");
		if (!salt || !hash) {
			resolve(false);
			return;
		}

		crypto.pbkdf2(
			password,
			salt,
			ITERATIONS,
			KEY_LENGTH,
			DIGEST,
			(err, derivedKey) => {
				if (err) {
					reject(err);
					return;
				}

				const derivedHash = derivedKey.toString("hex");

				// Timing-safe comparison
				if (hash.length !== derivedHash.length) {
					resolve(false);
					return;
				}

				const isValid = crypto.timingSafeEqual(
					Buffer.from(hash),
					Buffer.from(derivedHash),
				);
				resolve(isValid);
			},
		);
	});
}

/**
 * Validate password strength.
 * Returns null if valid, or an error message if invalid.
 */
export function validatePasswordStrength(password: string): string | null {
	if (password.length < 8) {
		return "Password must be at least 8 characters long";
	}

	if (password.length > 128) {
		return "Password must be at most 128 characters long";
	}

	return null;
}

/**
 * Validate email format.
 * Returns null if valid, or an error message if invalid.
 */
export function validateEmail(email: string): string | null {
	// Basic email validation regex
	const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

	if (!emailRegex.test(email)) {
		return "Invalid email format";
	}

	if (email.length > 254) {
		return "Email must be at most 254 characters long";
	}

	return null;
}
