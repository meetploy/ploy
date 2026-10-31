import {
	createCipheriv,
	createDecipheriv,
	createHash,
	hkdfSync,
	randomBytes,
} from "node:crypto";

export const PROFILE_WATCHDOG_MARGIN_MS = 10_000;

export const PRIVATE_PROFILE_ROOT = "/run/ploy/private-profiles";
export const PROFILE_EXPIRY_BUFFER_MS = 60_000;
export type PrivateProfileErrorCode =
	| "PROFILE_INVALID"
	| "PROFILE_EXPIRED"
	| "PROFILE_REVOKED"
	| "PROFILE_NOT_FOUND"
	| "PROFILE_AUTHENTICATION_FAILED"
	| "LEASE_INVALID"
	| "LEASE_EXPIRED"
	| "LEASE_REVOKED"
	| "LEASE_NOT_FOUND"
	| "CONNECTION_BUSY"
	| "PROTECTION_UNAVAILABLE"
	| "ROOT_EXEC_UNCONFIRMED"
	| "REVOCATION_INCOMPLETE"
	| "PRIVATE_PROFILE_OPERATION_UNCERTAIN";
export class PrivateProfileError extends Error {
	public constructor(public readonly code: PrivateProfileErrorCode) {
		super(code);
		this.name = "PrivateProfileError";
	}
}
export interface PrivateProfileBinding {
	profileId: string;
	organizationId: string;
	projectId: string;
	ownerId: string;
	ownerIssuer: string;
	ownerSubject: string;
	tenantId: string;
	connectionId: string;
	family: string;
	provider: string;
	providerIssuer: string;
	providerAccountHash: string;
	version: number;
	generation: number;
	expiresAt: number;
}
export interface PrivateProfileFile {
	name: string;
	contentBase64: string;
}
export interface PrivateProfilePayload {
	files: PrivateProfileFile[];
}
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const filename = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export function assertPrivateIdentifier(value: string): void {
	if (typeof value !== "string" || !identifier.test(value)) {
		throw new PrivateProfileError("PROFILE_INVALID");
	}
}
export function validateProfileBinding(binding: PrivateProfileBinding): void {
	for (const value of [
		binding.profileId,
		binding.organizationId,
		binding.projectId,
		binding.ownerId,
		binding.tenantId,
		binding.connectionId,
		binding.family,
		binding.provider,
	]) {
		assertPrivateIdentifier(value);
	}
	for (const value of [
		binding.ownerIssuer,
		binding.ownerSubject,
		binding.providerIssuer,
	]) {
		if (
			typeof value !== "string" ||
			value.length < 1 ||
			value.length > 2048 ||
			Array.from(value).some(
				(character) =>
					character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
			)
		) {
			throw new PrivateProfileError("PROFILE_INVALID");
		}
	}
	if (!/^[a-f0-9]{64}$/.test(binding.providerAccountHash)) {
		throw new PrivateProfileError("PROFILE_INVALID");
	}
	if (
		![binding.version, binding.generation].every(
			(n) => Number.isSafeInteger(n) && n > 0,
		) ||
		!Number.isSafeInteger(binding.expiresAt) ||
		binding.expiresAt <= 0
	) {
		throw new PrivateProfileError("PROFILE_INVALID");
	}
}
export function validateProfilePayload(payload: PrivateProfilePayload): void {
	if (
		!payload ||
		!Array.isArray(payload.files) ||
		payload.files.length < 1 ||
		payload.files.length > 16
	) {
		throw new PrivateProfileError("PROFILE_INVALID");
	}
	const names = new Set<string>();
	let bytes = 0;
	for (const file of payload.files) {
		if (
			!file ||
			typeof file.name !== "string" ||
			!filename.test(file.name) ||
			names.has(file.name) ||
			typeof file.contentBase64 !== "string" ||
			file.contentBase64.length > 131072 ||
			!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
				file.contentBase64,
			)
		) {
			throw new PrivateProfileError("PROFILE_INVALID");
		}
		const content = Buffer.from(file.contentBase64, "base64");
		if (
			content.length === 0 ||
			content.toString("base64") !== file.contentBase64
		) {
			throw new PrivateProfileError("PROFILE_INVALID");
		}
		bytes += content.length;
		names.add(file.name);
	}
	if (bytes > 65536) {
		throw new PrivateProfileError("PROFILE_INVALID");
	}
}
function profileAad(binding: PrivateProfileBinding): Buffer {
	validateProfileBinding(binding);
	return Buffer.from(
		JSON.stringify([
			"ploy-private-profile",
			1,
			binding.profileId,
			binding.organizationId,
			binding.projectId,
			binding.ownerId,
			binding.ownerIssuer,
			binding.ownerSubject,
			binding.tenantId,
			binding.connectionId,
			binding.family,
			binding.provider,
			binding.providerIssuer,
			binding.providerAccountHash,
			binding.version,
			binding.generation,
			binding.expiresAt,
		]),
	);
}
function profileKey(key: Buffer): Buffer {
	if (key.length < 32) {
		throw new PrivateProfileError("PROFILE_AUTHENTICATION_FAILED");
	}
	return Buffer.from(
		hkdfSync("sha256", key, Buffer.alloc(0), "ploy-private-profile:v1", 32),
	);
}
export function sealPrivateProfile(
	binding: PrivateProfileBinding,
	payload: PrivateProfilePayload,
	key: Buffer,
): string {
	validateProfilePayload(payload);
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", profileKey(key), iv);
	cipher.setAAD(profileAad(binding));
	const ciphertext = Buffer.concat([
		cipher.update(JSON.stringify(payload)),
		cipher.final(),
	]);
	const keyId = createHash("sha256").update(key).digest("hex").slice(0, 16);
	return [
		"ploy-profile",
		"v1",
		keyId,
		iv.toString("base64url"),
		cipher.getAuthTag().toString("base64url"),
		ciphertext.toString("base64url"),
	].join(":");
}
export function openPrivateProfile(
	binding: PrivateProfileBinding,
	envelope: string,
	keys: readonly Buffer[],
): PrivateProfilePayload {
	try {
		const parts = envelope.split(":");
		if (
			parts.length !== 6 ||
			parts[0] !== "ploy-profile" ||
			parts[1] !== "v1"
		) {
			throw new Error();
		}
		const key = keys.find(
			(k) =>
				createHash("sha256").update(k).digest("hex").slice(0, 16) === parts[2],
		);
		if (!key) {
			throw new Error();
		}
		const iv = Buffer.from(parts[3], "base64url"),
			tag = Buffer.from(parts[4], "base64url");
		if (iv.length !== 12 || tag.length !== 16) {
			throw new Error();
		}
		const decipher = createDecipheriv("aes-256-gcm", profileKey(key), iv);
		decipher.setAAD(profileAad(binding));
		decipher.setAuthTag(tag);
		const payload = JSON.parse(
			Buffer.concat([
				decipher.update(Buffer.from(parts[5], "base64url")),
				decipher.final(),
			]).toString("utf8"),
		) as PrivateProfilePayload;
		validateProfilePayload(payload);
		return payload;
	} catch {
		throw new PrivateProfileError("PROFILE_AUTHENTICATION_FAILED");
	}
}
export function privateProfileDirectory(profileId: string): string {
	assertPrivateIdentifier(profileId);
	return `${PRIVATE_PROFILE_ROOT}/${profileId}`;
}
