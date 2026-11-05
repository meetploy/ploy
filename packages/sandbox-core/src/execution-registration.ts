import { createPrivateKey, randomBytes, sign } from "node:crypto";

import { z } from "zod";

import {
	deriveInitialExecutionAdmission,
	executionInitialAdmissionDescriptorSchema,
} from "./execution-admission.js";
import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import { trustedExecutionIssuerSchema } from "./execution-ledger.js";
import { executionAuthorityKeySchema } from "./execution-proof-contract.js";

import type { TrustedExecutionIssuer } from "./execution-ledger.js";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
export const EXECUTION_REGISTRATION_NAMESPACE = "/execution-backends";
export const executionRegistrationRequestSchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("backend-execution-request"),
		purpose: z.literal("execution-recovery"),
		action: z.enum(["register-initial", "initial-metadata"]),
		audience: z.enum(["ploy:execution-admission:v1", "ploy:execution-read:v1"]),
		issuerId: id,
		issuerRevision: revision,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
		issuedAt: time,
		expiresAt: time,
		requestHash: hash,
		descriptor: executionInitialAdmissionDescriptorSchema,
		signature,
	})
	.strict()
	.refine(
		(value) =>
			value.audience ===
			(value.action === "register-initial"
				? "ploy:execution-admission:v1"
				: "ploy:execution-read:v1"),
		{ message: "Execution purpose/action audience mismatch" },
	)
	.refine(
		(value) =>
			value.expiresAt > value.issuedAt &&
			value.expiresAt - value.issuedAt <= 30000,
		{ message: "Registration request lifetime invalid" },
	);
export type ExecutionRegistrationRequest = z.infer<
	typeof executionRegistrationRequestSchema
>;

export const executionRegistrationReceiptSchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("platform-execution-receipt"),
		purpose: z.literal("execution-recovery"),
		action: z.enum(["register-initial", "initial-metadata"]),
		audience: z.string().max(256),
		platformIssuerId: id,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
		requestHash: hash,
		issuedAt: time,
		expiresAt: time,
		registration: z
			.object({
				registrationId: hash,
				allocationId: hash,
				attemptId: id,
				epoch: revision,
				bootId: id,
				parentContentHash: hash,
				reservationIntentHash: hash,
				originalExecutionExpiresAt: time,
				state: z.enum(["reserved", "unknown", "closed"]),
			})
			.strict(),
		signature,
	})
	.strict()
	.refine(
		(value) =>
			value.expiresAt > value.issuedAt &&
			value.expiresAt - value.issuedAt <= 30000,
		{ message: "Registration receipt lifetime invalid" },
	);
export type ExecutionRegistrationReceipt = z.infer<
	typeof executionRegistrationReceiptSchema
>;

function invalid(code = "EXECUTION_REGISTRATION_INVALID"): never {
	throw new ExecutionAuthorityError(code);
}
function rawObject(raw: unknown): Record<string, unknown> {
	const value = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	executionSignedBytes(value);
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return invalid();
	}
	return value as Record<string, unknown>;
}
function unsigned<T extends { signature: string }>(value: T) {
	const { signature: _signature, ...body } = value;
	return body;
}
function signBody(value: unknown, privateKey: string): string {
	try {
		if (privateKey.length > 4096) {
			return invalid();
		}
		const key = createPrivateKey(privateKey);
		if (key.asymmetricKeyType !== "ed25519") {
			return invalid();
		}
		return sign(null, executionSignedBytes(value), key).toString("base64url");
	} catch {
		return invalid();
	}
}
export function executionRegistrationRequestHash(
	value: ExecutionRegistrationRequest,
): string {
	const { signature: _signature, requestHash: _requestHash, ...body } = value;
	return executionCanonicalHash("execution-registration-request", body);
}
export function signExecutionRegistrationRequest(
	raw: unknown,
	privateKey: string,
): ExecutionRegistrationRequest {
	const input = rawObject(raw);
	if ("signature" in input || "requestHash" in input) {
		return invalid();
	}
	const value = executionRegistrationRequestSchema.parse({
		...input,
		requestHash: "0".repeat(64),
		signature: "A".repeat(86),
	});
	value.requestHash = executionRegistrationRequestHash(value);
	return executionRegistrationRequestSchema.parse({
		...value,
		signature: signBody(unsigned(value), privateKey),
	});
}
export function verifyExecutionRegistrationRequest(
	raw: unknown,
	rawTrust: TrustedExecutionIssuer | ExecutionRegistrationPublicTrust,
	now: number,
): ExecutionRegistrationRequest {
	const value = executionRegistrationRequestSchema.parse(rawObject(raw));
	const trust = registrationTrust(rawTrust);
	const enrollment = value.descriptor.enrollment;
	const keys = trust.keys.filter(
		(key) =>
			key.role === "backend-response" &&
			key.status === "active" &&
			key.issuerId === value.issuerId &&
			key.issuerRevision === value.issuerRevision &&
			key.keyId === value.keyId &&
			key.keyRevision === value.keyRevision &&
			key.registryRevision === value.registryRevision,
	);
	if (
		value.issuerId !== trust.allocationIssuerId ||
		keys.length !== 1 ||
		enrollment.allocationIssuerId !== trust.allocationIssuerId ||
		enrollment.organizationId !== trust.organizationId ||
		enrollment.projectId !== trust.projectId ||
		enrollment.trustedBackendOwnerId !== trust.trustedBackendOwnerId ||
		enrollment.backendPrincipalId !== trust.backendPrincipalId ||
		enrollment.backendDeploymentId !== trust.backendDeploymentId ||
		enrollment.delegationHash !== trust.delegationHash ||
		!Number.isSafeInteger(now) ||
		now < value.issuedAt ||
		now >= value.expiresAt ||
		value.requestHash !== executionRegistrationRequestHash(value) ||
		!verifyExecutionSignature(
			unsigned(value),
			value.signature,
			keys[0].publicKey,
		)
	) {
		return invalid();
	}
	if (
		value.action === "register-initial" &&
		(now >= value.descriptor.original.executionExpiresAt ||
			value.expiresAt > value.descriptor.original.executionExpiresAt)
	) {
		return invalid("EXECUTION_REGISTRATION_EXPIRED");
	}
	return value;
}
export function signExecutionRegistrationReceipt(
	raw: unknown,
	privateKey: string,
): ExecutionRegistrationReceipt {
	const input = rawObject(raw);
	if ("signature" in input) {
		return invalid();
	}
	const value = executionRegistrationReceiptSchema.parse({
		...input,
		signature: "A".repeat(86),
	});
	return executionRegistrationReceiptSchema.parse({
		...value,
		signature: signBody(unsigned(value), privateKey),
	});
}
export function verifyExecutionRegistrationReceipt(
	raw: unknown,
	request: ExecutionRegistrationRequest,
	rawIssuer: TrustedExecutionIssuer | ExecutionRegistrationPublicTrust,
	now: number,
): ExecutionRegistrationReceipt {
	const value = executionRegistrationReceiptSchema.parse(rawObject(raw));
	const trust = registrationTrust(rawIssuer);
	verifyExecutionRegistrationRequest(request, trust, now);
	const derived = deriveInitialExecutionAdmission(request.descriptor);
	const keys = trust.keys.filter(
		(key) =>
			key.status === "active" &&
			key.role === "platform-request" &&
			key.issuerId === value.platformIssuerId &&
			key.keyId === value.keyId &&
			key.keyRevision === value.keyRevision &&
			key.registryRevision === value.registryRevision,
	);
	if (
		keys.length !== 1 ||
		value.action !== request.action ||
		value.audience !== `backend-execution:${trust.backendDeploymentId}:v2` ||
		value.nonce !== request.nonce ||
		value.requestHash !== request.requestHash ||
		value.issuedAt < request.issuedAt ||
		value.expiresAt > request.expiresAt ||
		now < value.issuedAt ||
		now >= value.expiresAt ||
		value.registration.registrationId !==
			derived.receipts.originalAdmissionReceiptId ||
		value.registration.allocationId !== derived.allocationId ||
		value.registration.attemptId !== derived.subject.attemptId ||
		value.registration.epoch !== derived.subject.epoch ||
		value.registration.bootId !== derived.subject.bootId ||
		value.registration.parentContentHash !== derived.parentContentHash ||
		value.registration.reservationIntentHash !==
			derived.reservationIntentHash ||
		value.registration.originalExecutionExpiresAt !==
			derived.subject.executionExpiresAt ||
		!verifyExecutionSignature(
			unsigned(value),
			value.signature,
			keys[0].publicKey,
		)
	) {
		return invalid();
	}
	return value;
}
export interface ExecutionRegistrationClientOptions {
	origin: string;
	issuer: () => Promise<ExecutionRegistrationPublicTrust>;
	backendPrivateKey: string;
	transport?: typeof fetch;
	clock?: () => number;
}
/** Actual bounded backend -> Ploy metadata registration transport. No Root controls or fallback. */
export class ExecutionRegistrationClient {
	readonly #options: ExecutionRegistrationClientOptions;
	readonly #origin: string;
	public constructor(options: ExecutionRegistrationClientOptions) {
		let url: URL;
		try {
			url = new URL(options.origin);
		} catch {
			throw new ExecutionAuthorityError("EXECUTION_REGISTRATION_INVALID");
		}
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			url.pathname !== "/"
		) {
			invalid();
		}
		this.#origin = url.origin;
		this.#options = Object.freeze({ ...options });
	}
	public async request(
		action: ExecutionRegistrationRequest["action"],
		descriptor: unknown,
	): Promise<ExecutionRegistrationReceipt> {
		const signal = AbortSignal.timeout(30000);
		const trust = executionRegistrationPublicTrustSchema.parse(
			await registrationBounded(this.#options.issuer(), signal),
		);
		const keys = trust.keys.filter(
			(candidate) =>
				candidate.role === "backend-response" &&
				candidate.status === "active" &&
				candidate.issuerId === trust.allocationIssuerId,
		);
		if (keys.length !== 1) {
			return invalid();
		}
		const key = keys[0];
		const now = (this.#options.clock ?? Date.now)();
		const parsed = executionInitialAdmissionDescriptorSchema.parse(
			rawObject(descriptor),
		);
		const request = signExecutionRegistrationRequest(
			{
				version: 2,
				authorityClass: "backend-execution-request",
				purpose: "execution-recovery",
				action,
				audience:
					action === "register-initial"
						? "ploy:execution-admission:v1"
						: "ploy:execution-read:v1",
				issuerId: trust.allocationIssuerId,
				issuerRevision: key.issuerRevision,
				keyId: key.keyId,
				keyRevision: key.keyRevision,
				registryRevision: key.registryRevision,
				nonce: randomBytes(32).toString("base64url"),
				issuedAt: now,
				expiresAt:
					action === "register-initial"
						? Math.min(now + 30000, parsed.original.executionExpiresAt)
						: now + 30000,
				descriptor: parsed,
			},
			this.#options.backendPrivateKey,
		);
		verifyExecutionRegistrationRequest(request, trust, now);
		let dispatched = false;
		try {
			dispatched = true;
			const path =
				action === "register-initial" ? "initial" : "initial-metadata";
			const response = await registrationBounded(
				(this.#options.transport ?? fetch)(
					`${this.#origin}${EXECUTION_REGISTRATION_NAMESPACE}/${encodeURIComponent(trust.allocationIssuerId)}/${path}`,
					{
						method: "POST",
						redirect: "manual",
						signal,
						headers: {
							"Content-Type": "application/json",
							"Cache-Control": "no-store",
						},
						body: JSON.stringify(request),
					},
				),
				signal,
			);
			if (
				response.redirected ||
				(response.status >= 300 && response.status < 400)
			) {
				try {
					void response.body?.cancel().catch(() => undefined);
				} catch {
					// Cleanup must not replace or delay redirect rejection.
				}
				throw new TypeError("Redirect response rejected");
			}
			if (!response.ok || !response.body) {
				return invalid("EXECUTION_REGISTRATION_UNAVAILABLE");
			}
			const reader = response.body.getReader();
			const chunks: Buffer[] = [];
			let length = 0;
			try {
				for (;;) {
					const next = await registrationBounded(reader.read(), signal);
					if (next.done) {
						break;
					}
					const chunk: unknown = next.value;
					if (!(chunk instanceof Uint8Array)) {
						return invalid();
					}
					length += chunk.byteLength;
					if (length > 1024 * 1024) {
						return invalid();
					}
					chunks.push(Buffer.from(chunk));
				}
			} finally {
				void reader.cancel().catch(() => undefined);
				reader.releaseLock();
			}
			const current = await registrationBounded(this.#options.issuer(), signal);
			return verifyExecutionRegistrationReceipt(
				new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)),
				request,
				current,
				(this.#options.clock ?? Date.now)(),
			);
		} catch {
			return invalid(
				dispatched && action === "register-initial"
					? "EXECUTION_REGISTRATION_UNCERTAIN"
					: "EXECUTION_REGISTRATION_UNAVAILABLE",
			);
		}
	}
}
async function registrationBounded<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	if (signal.aborted) {
		return invalid("EXECUTION_REGISTRATION_UNAVAILABLE");
	}
	let abort: (() => void) | undefined;
	const cancelled = new Promise<never>((_resolve, reject) => {
		abort = () =>
			reject(new ExecutionAuthorityError("EXECUTION_REGISTRATION_UNAVAILABLE"));
		signal.addEventListener("abort", abort, { once: true });
	});
	try {
		return await Promise.race([promise, cancelled]);
	} finally {
		if (abort) {
			signal.removeEventListener("abort", abort);
		}
	}
}

/** Source-owned CURRENT public enrollment only. No Ploy server signer alias or private key. */
export const executionRegistrationPublicTrustSchema = z
	.object({
		backendDeploymentId: id,
		organizationId: id,
		projectId: id,
		trustedBackendOwnerId: id,
		backendPrincipalId: id,
		allocationIssuerId: id,
		delegationHash: hash,
		keys: z.array(executionAuthorityKeySchema).min(1).max(64),
	})
	.strict()
	.refine(
		(value) =>
			value.keys.every(
				(key) =>
					key.backendDeploymentId === value.backendDeploymentId &&
					key.organizationId === value.organizationId &&
					key.projectId === value.projectId &&
					key.delegationHash === value.delegationHash,
			),
		{ message: "Public registration trust scope mismatch" },
	);
export type ExecutionRegistrationPublicTrust = z.infer<
	typeof executionRegistrationPublicTrustSchema
>;
export function executionRegistrationPublicTrust(
	issuer: TrustedExecutionIssuer,
): ExecutionRegistrationPublicTrust {
	const value = trustedExecutionIssuerSchema.parse(issuer);
	if (value.status !== "active") {
		return invalid();
	}
	return executionRegistrationPublicTrustSchema.parse({
		backendDeploymentId: value.backendDeploymentId,
		organizationId: value.organizationId,
		projectId: value.projectId,
		trustedBackendOwnerId: value.trustedBackendOwnerId,
		backendPrincipalId: value.backendPrincipalId,
		allocationIssuerId: value.id,
		delegationHash: value.publicMetadata.delegationHash,
		keys: value.publicMetadata.keys,
	});
}
function registrationTrust(
	raw: TrustedExecutionIssuer | ExecutionRegistrationPublicTrust,
): ExecutionRegistrationPublicTrust {
	const value = rawObject(raw);
	return "publicMetadata" in value
		? executionRegistrationPublicTrust(raw as TrustedExecutionIssuer)
		: executionRegistrationPublicTrustSchema.parse(value);
}
