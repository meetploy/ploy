import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

function getEncryptionKey(): Buffer {
	const key = process.env.PLOY_SECRETS_ENCRYPTION_KEY;
	if (!key) {
		throw new Error(
			"PLOY_SECRETS_ENCRYPTION_KEY environment variable is required for external secrets",
		);
	}
	// Key must be 32 bytes (256 bits) - accept hex-encoded or raw
	if (key.length === 64) {
		return Buffer.from(key, "hex");
	}
	if (key.length === 32) {
		return Buffer.from(key, "utf8");
	}
	throw new Error(
		"PLOY_SECRETS_ENCRYPTION_KEY must be 32 bytes (raw) or 64 hex characters",
	);
}

/**
 * Encrypts a plaintext secret value using AES-256-GCM.
 * Returns a base64-encoded string containing: IV + ciphertext + auth tag
 */
export function encryptSecret(plaintext: string): string {
	const key = getEncryptionKey();
	const iv = randomBytes(IV_LENGTH);
	const cipher = createCipheriv(ALGORITHM, key, iv);

	const encrypted = Buffer.concat([
		cipher.update(plaintext, "utf8"),
		cipher.final(),
	]);
	const tag = cipher.getAuthTag();

	// Format: IV (12 bytes) + ciphertext + tag (16 bytes)
	const combined = Buffer.concat([iv, encrypted, tag]);
	return combined.toString("base64");
}

/**
 * Decrypts a secret value that was encrypted with encryptSecret.
 * Input is the base64-encoded string from encryptSecret.
 */
export function decryptSecret(encryptedBase64: string): string {
	const key = getEncryptionKey();
	const combined = Buffer.from(encryptedBase64, "base64");

	const iv = combined.subarray(0, IV_LENGTH);
	const tag = combined.subarray(combined.length - TAG_LENGTH);
	const ciphertext = combined.subarray(IV_LENGTH, combined.length - TAG_LENGTH);

	const decipher = createDecipheriv(ALGORITHM, key, iv);
	decipher.setAuthTag(tag);

	const decrypted = Buffer.concat([
		decipher.update(ciphertext),
		decipher.final(),
	]);
	return decrypted.toString("utf8");
}
