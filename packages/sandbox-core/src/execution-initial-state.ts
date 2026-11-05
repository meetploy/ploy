import { createPrivateKey, sign } from "node:crypto";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import {
	executionInitialLifecycleConfigSchema,
	executionInitialLifecycleRequestSchema,
	executionInitialLifecycleSelectorSchema,
	executionInitialStartCommitmentSchema,
} from "./execution-initial-lifecycle.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";

import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

/** Source-owned CURRENT read metadata only. Never an SDK lease, caller permission or Root owner. */
export const EXECUTION_INITIAL_STATE_PATH =
	"/internal/authority/v1/initial-state";
export const EXECUTION_INITIAL_STATE_WINDOW_MS = 250;
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
function encoded(bytes: number) {
	return z.string().refine((value) => {
		const decoded = Buffer.from(value, "base64url");
		return decoded.length === bytes && decoded.toString("base64url") === value;
	});
}
const nonce = encoded(32),
	signature = encoded(64);
function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_INITIAL_STATE_INVALID");
}
function rawValue(raw: unknown, max = 65536): unknown {
	if (typeof raw === "string" && Buffer.byteLength(raw) > max) {
		return invalid();
	}
	const value = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	if (executionSignedBytes(value).length > max) {
		return invalid();
	}
	return value;
}
function same(a: unknown, b: unknown) {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
const queryHeader = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("platform-initial-state-request"),
		purpose: z.literal("execution-initial"),
		audience: z.string().max(256),
		platformIssuerId: id,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		backendDeploymentId: id,
		initial: executionInitialLifecycleSelectorSchema,
		nonce,
		issuedAt: time,
		expiresAt: time,
		signature,
	})
	.strict();
export const executionInitialStateRequestSchema = z
	.discriminatedUnion("intent", [
		queryHeader.extend({ intent: z.literal("provision") }).strict(),
		queryHeader
			.extend({
				intent: z.literal("start"),
				originalStartCommitment: executionInitialStartCommitmentSchema,
			})
			.strict(),
	])
	.superRefine((value, context) => {
		if (
			value.audience !==
				`phantom:initial-state:${value.backendDeploymentId}:v1` ||
			value.issuedAt >= value.expiresAt ||
			value.expiresAt - value.issuedAt > EXECUTION_INITIAL_STATE_WINDOW_MS ||
			value.expiresAt > value.initial.subject.executionExpiresAt ||
			value.initial.startId !==
				executionCanonicalHash("execution-initial-lifecycle", {
					initialDescriptorHash: value.initial.initialDescriptorHash,
				})
		) {
			context.addIssue({
				code: "custom",
				message: "Invalid original state-read scope/window",
			});
		}
	});
// Reuse the exact reviewed v1 START facts and normal-config source fields, not parallel schemas.
const startVariant = executionInitialLifecycleRequestSchema.options[2];
const initialFacts = z
	.object({
		initial: executionInitialLifecycleSelectorSchema,
		initialAgentHash: hash,
		apiUrl: executionInitialLifecycleConfigSchema.shape.apiUrl,
		publicSource:
			executionInitialLifecycleConfigSchema.shape.initialExecution.shape
				.publicSource,
		authorization: startVariant.shape.authorization,
	})
	.strict();
export const executionInitialStateFactsSchema = z.discriminatedUnion("phase", [
	initialFacts
		.extend({ phase: z.literal("registered"), startingCommitment: z.null() })
		.strict(),
	initialFacts
		.extend({
			phase: z.literal("starting"),
			startingCommitment: executionInitialStartCommitmentSchema,
		})
		.strict(),
	initialFacts
		.extend({
			phase: z.literal("launched"),
			startingCommitment: executionInitialStartCommitmentSchema,
		})
		.strict(),
]);
export const executionInitialStateResponseSchema = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("backend-initial-state-response"),
		purpose: z.literal("execution-initial"),
		audience: z.literal("ploy:execution-initial-state:v1"),
		issuerId: id,
		issuerRevision: revision,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		request: executionInitialStateRequestSchema,
		requestHash: hash,
		nonce,
		issuedAt: time,
		expiresAt: time,
		facts: executionInitialStateFactsSchema,
		signature,
	})
	.strict()
	.superRefine((value, context) => {
		const request = value.request;
		if (
			value.requestHash !==
				executionCanonicalHash("execution-initial-state-query", request) ||
			value.nonce !== request.nonce ||
			value.issuedAt < request.issuedAt ||
			value.issuedAt >= value.expiresAt ||
			value.expiresAt > request.expiresAt ||
			!same(value.facts.initial, request.initial) ||
			(request.intent === "provision" && value.facts.phase !== "registered") ||
			(request.intent === "start" &&
				(value.facts.phase === "registered" ||
					!same(
						value.facts.startingCommitment,
						request.originalStartCommitment,
					)))
		) {
			context.addIssue({
				code: "custom",
				message: "Current state response/query binding mismatch",
			});
		}
	});
export type ExecutionInitialStateRequest = z.infer<
	typeof executionInitialStateRequestSchema
>;
export type ExecutionInitialStateResponse = z.infer<
	typeof executionInitialStateResponseSchema
>;
export type ExecutionInitialStateFacts = z.infer<
	typeof executionInitialStateFactsSchema
>;
export interface ExecutionInitialStateExpected {
	trust: ExecutionRegistrationPublicTrust;
	now: number;
	sourceOrigin?: string;
}
function currentTrust(raw: unknown) {
	const trust = executionRegistrationPublicTrustSchema.parse(
		rawValue(raw, 131072),
	);
	const identities = new Set<string>(),
		active = new Set<string>();
	for (const key of trust.keys) {
		const identity = executionSignedBytes([
				key.issuerId,
				key.keyId,
				key.keyRevision,
				key.registryRevision,
			]).toString(),
			name = executionSignedBytes([key.issuerId, key.keyId]).toString();
		if (
			identities.has(identity) ||
			(key.status === "active" && active.has(name)) ||
			trust.keys.some(
				(other) => other.role !== key.role && other.publicKey === key.publicKey,
			)
		) {
			return invalid();
		}
		identities.add(identity);
		if (key.status === "active") {
			active.add(name);
		}
	}
	return trust;
}
function unsigned<T extends { signature: string }>(value: T) {
	const { signature: _signature, ...body } = value;
	return body;
}
function authenticate(
	value: {
		signature: string;
		keyId: string;
		keyRevision: number;
		registryRevision: number;
	},
	issuerId: string,
	role: "platform-request" | "backend-response",
	trust: ExecutionRegistrationPublicTrust,
	issuerRevision?: number,
) {
	const keys = trust.keys.filter(
		(key) =>
			key.status === "active" &&
			key.role === role &&
			key.issuerId === issuerId &&
			key.keyId === value.keyId &&
			key.keyRevision === value.keyRevision &&
			key.registryRevision === value.registryRevision &&
			(issuerRevision === undefined || key.issuerRevision === issuerRevision),
	);
	if (
		keys.length !== 1 ||
		!verifyExecutionSignature(
			unsigned(value),
			value.signature,
			keys[0].publicKey,
		)
	) {
		return invalid();
	}
}
export function executionInitialStateRequestHash(raw: unknown): string {
	try {
		return executionCanonicalHash(
			"execution-initial-state-query",
			executionInitialStateRequestSchema.parse(rawValue(raw)),
		);
	} catch {
		return invalid();
	}
}
export function verifyExecutionInitialStateRequest(
	raw: unknown,
	expected: ExecutionInitialStateExpected,
): ExecutionInitialStateRequest {
	try {
		executionSignedBytes(expected);
		const value = executionInitialStateRequestSchema.parse(rawValue(raw)),
			trust = currentTrust(expected.trust),
			subject = value.initial.subject;
		if (
			!Number.isSafeInteger(expected.now) ||
			expected.now < value.issuedAt ||
			expected.now >= value.expiresAt ||
			value.backendDeploymentId !== trust.backendDeploymentId
		) {
			return invalid();
		}
		for (const key of [
			"organizationId",
			"projectId",
			"trustedBackendOwnerId",
			"backendPrincipalId",
			"allocationIssuerId",
		] as const) {
			if (subject[key] !== trust[key]) {
				return invalid();
			}
		}
		authenticate(value, value.platformIssuerId, "platform-request", trust);
		return value;
	} catch {
		return invalid();
	}
}
/** Authenticated own Source facts only; no effect/current-funding proof is manufactured by this verifier. */
export function verifyExecutionInitialStateResponse(
	raw: unknown,
	rawRequest: unknown,
	expected: ExecutionInitialStateExpected,
): ExecutionInitialStateResponse {
	try {
		executionSignedBytes(expected);
		const request = verifyExecutionInitialStateRequest(rawRequest, expected),
			value = executionInitialStateResponseSchema.parse(rawValue(raw)),
			trust = currentTrust(expected.trust);
		if (
			!same(value.request, request) ||
			value.requestHash !== executionInitialStateRequestHash(request) ||
			value.issuerId !== trust.allocationIssuerId ||
			expected.now < value.issuedAt ||
			expected.now >= value.expiresAt ||
			!expected.sourceOrigin
		) {
			return invalid();
		}
		const origin = new URL(expected.sourceOrigin);
		if (
			origin.protocol !== "https:" ||
			origin.username ||
			origin.password ||
			origin.search ||
			origin.hash ||
			origin.pathname !== "/" ||
			new URL(value.facts.apiUrl).origin !== origin.origin
		) {
			return invalid();
		}
		authenticate(
			value,
			value.issuerId,
			"backend-response",
			trust,
			value.issuerRevision,
		);
		return value;
	} catch {
		return invalid();
	}
}
function signRecord<T extends { signature: string }>(
	schema: z.ZodType<T>,
	raw: unknown,
	privateKey: string,
): T {
	const input = rawValue(raw);
	if (
		!input ||
		typeof input !== "object" ||
		Array.isArray(input) ||
		"signature" in input ||
		typeof privateKey !== "string" ||
		privateKey.length > 4096
	) {
		return invalid();
	}
	const value = schema.parse({ ...input, signature: "A".repeat(86) }),
		key = createPrivateKey(privateKey);
	if (key.asymmetricKeyType !== "ed25519") {
		return invalid();
	}
	return schema.parse({
		...unsigned(value),
		signature: sign(null, executionSignedBytes(unsigned(value)), key).toString(
			"base64url",
		),
	});
}
export function signExecutionInitialStateRequest(
	raw: unknown,
	privateKey: string,
): ExecutionInitialStateRequest {
	try {
		return signRecord(executionInitialStateRequestSchema, raw, privateKey);
	} catch {
		return invalid();
	}
}
export function signExecutionInitialStateResponse(
	raw: unknown,
	privateKey: string,
): ExecutionInitialStateResponse {
	try {
		return signRecord(executionInitialStateResponseSchema, raw, privateKey);
	} catch {
		return invalid();
	}
}
