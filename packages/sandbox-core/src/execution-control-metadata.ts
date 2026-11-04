import { createHash, createPrivateKey, sign } from "node:crypto";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import { executionAssertionSchema } from "./execution-control.js";
import { currentAuthorizationSubjectSchema } from "./execution-proof-contract.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";
import { executionRootAuthorizationPinSchema } from "./execution-root-authorization.js";

import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

const fields = executionAssertionSchema.shape;
export const executionControlMetadataRequestSchema = z
	.object({
		assertion: z
			.object({
				version: z.literal(2),
				authorityClass: z.literal("read"),
				purpose: z.literal("execution-recovery"),
				audience: z.literal("ploy:execution-read:v1"),
				action: z.literal("metadata"),
				issuerId: fields.issuerId,
				issuerRevision: fields.issuerRevision,
				keyId: fields.keyId,
				keyRevision: fields.keyRevision,
				registryRevision: fields.registryRevision,
				allocationId: fields.allocationId,
				attemptId: fields.attemptId,
				epoch: fields.epoch,
				bootId: fields.bootId,
				contentHash: fields.contentHash,
				scopeHash: fields.scopeHash,
				allocationIssuerId: fields.issuerId,
				idempotencyKey: fields.idempotencyKey,
				requestHash: fields.requestHash,
				nonce: fields.nonce,
				issuedAt: fields.issuedAt,
				expiresAt: fields.expiresAt,
				signature: fields.signature,
			})
			.strict(),
		subject: currentAuthorizationSubjectSchema,
	})
	.strict()
	.refine(
		(value) => {
			const a = value.assertion,
				s = value.subject;
			return (
				a.expiresAt > a.issuedAt &&
				a.expiresAt - a.issuedAt <= 30000 &&
				a.expiresAt <= s.executionExpiresAt &&
				a.allocationId === s.allocationId &&
				a.attemptId === s.attemptId &&
				a.epoch === s.epoch &&
				a.bootId === s.bootId &&
				a.scopeHash === s.assignedScopeHash &&
				a.allocationIssuerId === s.allocationIssuerId
			);
		},
		{ message: "Metadata scope or lifetime mismatch" },
	);
export type ExecutionControlMetadataRequest = z.infer<
	typeof executionControlMetadataRequestSchema
>;

export const executionControlMetadataReplySchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("platform-execution-metadata"),
		purpose: z.literal("execution-recovery"),
		action: z.literal("metadata"),
		audience: z.string().min(1).max(256),
		platformIssuerId: fields.issuerId,
		keyId: fields.keyId,
		keyRevision: fields.keyRevision,
		registryRevision: fields.registryRevision,
		backendDeploymentId: fields.issuerId,
		request: executionControlMetadataRequestSchema,
		pin: executionRootAuthorizationPinSchema,
		contentHash: fields.contentHash,
		attemptReceiptId: fields.idempotencyKey,
		backupBindingHash: fields.contentHash.nullable(),
		upstreamAuthorizationProofHash: fields.contentHash,
		metadataOnly: z.literal(true),
		runtimeAvailable: z.literal(false),
		issuedAt: fields.issuedAt,
		expiresAt: fields.expiresAt,
		signature: fields.signature,
	})
	.strict()
	.refine(
		(value) => {
			const request = value.request;
			return (
				value.audience ===
					`backend-execution:${value.backendDeploymentId}:v2` &&
				value.issuedAt >= request.assertion.issuedAt &&
				value.expiresAt > value.issuedAt &&
				value.expiresAt <= request.assertion.expiresAt &&
				value.contentHash === request.assertion.contentHash &&
				value.pin.issuerId === request.assertion.allocationIssuerId &&
				value.pin.issuerRevision === request.assertion.issuerRevision &&
				value.pin.keyRevision === request.assertion.keyRevision &&
				executionSignedBytes(value.pin.subject).equals(
					executionSignedBytes(request.subject),
				)
			);
		},
		{ message: "Metadata reply binding mismatch" },
	);
export type ExecutionControlMetadataReply = z.infer<
	typeof executionControlMetadataReplySchema
>;

function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROL_METADATA_INVALID");
}
function object(raw: unknown): Record<string, unknown> {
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
function signature(value: unknown, privateKey: string): string {
	if (privateKey.length > 4096) {
		return invalid();
	}
	const key = createPrivateKey(privateKey);
	if (key.asymmetricKeyType !== "ed25519") {
		return invalid();
	}
	return sign(null, executionSignedBytes(value), key).toString("base64url");
}
export function executionControlMetadataRequestHash(
	value: ExecutionControlMetadataRequest,
): string {
	const request = executionControlMetadataRequestSchema.parse(value);
	return createHash("sha256")
		.update(
			executionSignedBytes({
				domain: "ploy-execution:execution-control-metadata-request:v2",
				authorityClass: "read",
				action: "metadata",
				businessBody: { subject: request.subject },
			}),
		)
		.digest("hex");
}
export function signExecutionControlMetadataRequest(
	raw: unknown,
	privateKey: string,
): ExecutionControlMetadataRequest {
	try {
		const input = object(raw),
			a = object(input.assertion);
		if ("signature" in a || "requestHash" in a) {
			return invalid();
		}
		const value = executionControlMetadataRequestSchema.parse({
			...input,
			assertion: {
				...a,
				requestHash: "0".repeat(64),
				signature: "A".repeat(86),
			},
		});
		value.assertion.requestHash = executionControlMetadataRequestHash(value);
		value.assertion.signature = signature(
			unsigned(value.assertion),
			privateKey,
		);
		return executionControlMetadataRequestSchema.parse(value);
	} catch {
		return invalid();
	}
}
export function verifyExecutionControlMetadataRequest(
	raw: unknown,
	rawTrust: ExecutionRegistrationPublicTrust,
	now: number,
): ExecutionControlMetadataRequest {
	try {
		const value = executionControlMetadataRequestSchema.parse(object(raw));
		const trust = executionRegistrationPublicTrustSchema.parse(rawTrust),
			a = value.assertion,
			s = value.subject;
		const keys = trust.keys.filter(
			(key) =>
				key.status === "active" &&
				key.role === "backend-response" &&
				key.issuerId === a.issuerId &&
				key.issuerRevision === a.issuerRevision &&
				key.keyId === a.keyId &&
				key.keyRevision === a.keyRevision &&
				key.registryRevision === a.registryRevision,
		);
		if (
			!Number.isSafeInteger(now) ||
			now < a.issuedAt ||
			now >= a.expiresAt ||
			keys.length !== 1 ||
			a.issuerId !== trust.allocationIssuerId ||
			s.allocationIssuerId !== trust.allocationIssuerId ||
			s.organizationId !== trust.organizationId ||
			s.projectId !== trust.projectId ||
			s.trustedBackendOwnerId !== trust.trustedBackendOwnerId ||
			s.backendPrincipalId !== trust.backendPrincipalId ||
			s.controllerReadyEvidence.backendDeploymentId !==
				trust.backendDeploymentId ||
			a.requestHash !== executionControlMetadataRequestHash(value) ||
			!verifyExecutionSignature(unsigned(a), a.signature, keys[0].publicKey)
		) {
			return invalid();
		}
		return value;
	} catch {
		return invalid();
	}
}
export function signExecutionControlMetadataReply(
	raw: unknown,
	privateKey: string,
): ExecutionControlMetadataReply {
	try {
		const input = object(raw);
		if ("signature" in input) {
			return invalid();
		}
		const value = executionControlMetadataReplySchema.parse({
			...input,
			signature: "A".repeat(86),
		});
		return executionControlMetadataReplySchema.parse({
			...value,
			signature: signature(unsigned(value), privateKey),
		});
	} catch {
		return invalid();
	}
}
export function verifyExecutionControlMetadataReply(
	raw: unknown,
	request: ExecutionControlMetadataRequest,
	rawTrust: ExecutionRegistrationPublicTrust,
	now: number,
): ExecutionControlMetadataReply {
	try {
		const trust = executionRegistrationPublicTrustSchema.parse(rawTrust);
		verifyExecutionControlMetadataRequest(request, trust, now);
		const value = executionControlMetadataReplySchema.parse(object(raw));
		const keys = trust.keys.filter(
			(key) =>
				key.status === "active" &&
				key.role === "controller-evidence" &&
				key.issuerId === value.platformIssuerId &&
				key.keyId === value.keyId &&
				key.keyRevision === value.keyRevision &&
				key.registryRevision === value.registryRevision,
		);
		if (
			keys.length !== 1 ||
			value.backendDeploymentId !== trust.backendDeploymentId ||
			!executionSignedBytes(value.request).equals(
				executionSignedBytes(request),
			) ||
			now < value.issuedAt ||
			now >= value.expiresAt ||
			!verifyExecutionSignature(
				unsigned(value),
				value.signature,
				keys[0].publicKey,
			)
		) {
			return invalid();
		}
		return value;
	} catch {
		return invalid();
	}
}
