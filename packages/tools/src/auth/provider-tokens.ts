import {
	createCipheriv,
	createDecipheriv,
	hkdfSync,
	randomBytes,
} from "node:crypto";

const FORMAT = "v1";
const KEY_INFO = "ploy-auth-provider-token:v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function tokenKey(secret: string, info: string): Buffer {
	return Buffer.from(hkdfSync("sha256", secret, "", info, 32));
}

/**
 * Encrypts a provider token for the identities table with a key derived from
 * the project's auth secret, which never leaves the platform. Bound to the
 * identity row, so a ciphertext copied to another row does not decrypt.
 */
export function sealProviderToken(
	secret: string,
	identityId: string,
	value: string,
	info: string = KEY_INFO,
): string {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", tokenKey(secret, info), iv);
	cipher.setAAD(Buffer.from(identityId));
	const ciphertext = Buffer.concat([
		cipher.update(value, "utf8"),
		cipher.final(),
		cipher.getAuthTag(),
	]);
	return `${FORMAT}.${iv.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

/** The decrypted token, or null when it is missing or does not authenticate. */
export function openProviderToken(
	secret: string,
	identityId: string,
	sealed: string | null,
	info: string = KEY_INFO,
): string | null {
	const [format, iv, payload] = sealed?.split(".") ?? [];
	if (format !== FORMAT || !iv || !payload) {
		return null;
	}
	try {
		const data = Buffer.from(payload, "base64url");
		const decipher = createDecipheriv(
			"aes-256-gcm",
			tokenKey(secret, info),
			Buffer.from(iv, "base64url"),
		);
		decipher.setAAD(Buffer.from(identityId));
		decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
		return Buffer.concat([
			decipher.update(data.subarray(0, data.length - TAG_BYTES)),
			decipher.final(),
		]).toString("utf8");
	} catch {
		return null;
	}
}
