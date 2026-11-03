import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionRegistrationPublicTrustSchema,
	executionSignedBytes,
	parseExecutionJson,
} from "@meetploy/sandbox-core";
import { rootTransportContextSchema } from "@meetploy/sandbox-core/root-transport";

import type { ExecutionRegistrationPublicTrust } from "@meetploy/sandbox-core";

export const ROOT_TRUST_REQUEST_BYTES = 16 * 1024;
export const ROOT_TRUST_REPLY_BYTES = 128 * 1024;
const epoch = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const nonce = z
	.string()
	.regex(/^[A-Za-z0-9_-]{43}$/)
	.refine(
		(value) =>
			Buffer.from(value, "base64url").length === 32 &&
			Buffer.from(value, "base64url").toString("base64url") === value,
	);
const fields = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("root-control-trust-request"),
		context: rootTransportContextSchema,
		nonce,
		issuedAt: epoch,
		expiresAt: epoch,
	})
	.strict();
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_ROOT_TRUST_READ_UNAVAILABLE");
}
/** Existing executionCanonicalHash v2 domain is intentional, despite v1 wire. */
function requestHash(query: z.infer<typeof fields>): string {
	return executionCanonicalHash("root-control-trust-request", query);
}
export const rootTrustReadRequestSchema = fields
	.extend({ requestHash: digest })
	.strict()
	.refine((value) => {
		const { requestHash: hash, ...query } = value;
		return (
			value.issuedAt < value.expiresAt &&
			value.expiresAt - value.issuedAt <= 250 &&
			value.expiresAt <= value.context.target.originalExecutionExpiresAt &&
			hash === requestHash(query)
		);
	});
export const rootTrustReadReplySchema = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("root-control-trust-response"),
		request: rootTrustReadRequestSchema,
		observedAt: epoch,
		expiresAt: epoch,
		trust: executionRegistrationPublicTrustSchema,
	})
	.strict()
	.refine(
		(value) =>
			value.observedAt >= value.request.issuedAt &&
			value.observedAt < value.expiresAt &&
			value.expiresAt <= value.request.expiresAt,
	);
export type RootTrustReadRequest = z.infer<typeof rootTrustReadRequestSchema>;
export type RootTrustReadReply = z.infer<typeof rootTrustReadReplySchema>;
function bounded(raw: unknown, max: number): unknown {
	if (typeof raw === "string") {
		if (Buffer.byteLength(raw, "utf8") > max) {
			unavailable();
		}
		const parsed = parseExecutionJson(raw);
		if (executionSignedBytes(parsed).toString("utf8") !== raw) {
			unavailable();
		}
		return parsed;
	}
	const bytes = executionSignedBytes(raw);
	if (bytes.length > max) {
		unavailable();
	}
	return parseExecutionJson(bytes.toString("utf8"));
}
function same(a: unknown, b: unknown): boolean {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
const identity = [
	"backendDeploymentId",
	"organizationId",
	"projectId",
	"trustedBackendOwnerId",
	"backendPrincipalId",
	"allocationIssuerId",
	"delegationHash",
] as const;
function currentTrust(raw: unknown): ExecutionRegistrationPublicTrust {
	executionSignedBytes(raw);
	const trust = executionRegistrationPublicTrustSchema.parse(raw),
		seen = new Set<string>(),
		active = new Set<string>(),
		roles = new Map<string, string>();
	for (const key of trust.keys) {
		const id = executionSignedBytes({
			issuerId: key.issuerId,
			keyId: key.keyId,
			keyRevision: key.keyRevision,
			registryRevision: key.registryRevision,
		}).toString("utf8");
		if (seen.has(id)) {
			unavailable();
		}
		seen.add(id);
		if (key.status === "active") {
			const logical = executionSignedBytes({
				issuerId: key.issuerId,
				keyId: key.keyId,
			}).toString("utf8");
			if (active.has(logical)) {
				unavailable();
			}
			active.add(logical);
		}
		const role = roles.get(key.publicKey);
		if (role !== undefined && role !== key.role) {
			unavailable();
		}
		roles.set(key.publicKey, key.role);
	}
	return trust;
}
/** Metadata commitment only; no signer, Root capability, transport or current-state authority is created. */
export function buildRootTrustReadRequest(
	input: unknown,
): RootTrustReadRequest {
	const query = fields.parse(bounded(input, ROOT_TRUST_REQUEST_BYTES));
	return rootTrustReadRequestSchema.parse(
		bounded(
			{ ...query, requestHash: requestHash(query) },
			ROOT_TRUST_REQUEST_BYTES,
		),
	);
}
/** TLS/current independent Host enrollment is a separate prerequisite. This pure verifier never supplies it itself. */
export function verifyRootTrustReadReply(
	raw: unknown,
	originalRequest: unknown,
	pinnedTrust: unknown,
	now: number,
): RootTrustReadReply {
	if (!Number.isSafeInteger(now) || now < 0) {
		unavailable();
	}
	const request = rootTrustReadRequestSchema.parse(
		bounded(originalRequest, ROOT_TRUST_REQUEST_BYTES),
	);
	if (now < request.issuedAt || now >= request.expiresAt) {
		unavailable();
	}
	const reply = rootTrustReadReplySchema.parse(
		bounded(raw, ROOT_TRUST_REPLY_BYTES),
	);
	if (
		!same(reply.request, request) ||
		reply.observedAt > now ||
		now >= reply.expiresAt
	) {
		unavailable();
	}
	const pinned = currentTrust(pinnedTrust),
		trust = currentTrust(reply.trust),
		context = request.context;
	if (
		identity.some((key) => trust[key] !== pinned[key]) ||
		context.registration.backendDeploymentId !== pinned.backendDeploymentId ||
		context.target.organizationId !== pinned.organizationId ||
		context.target.projectId !== pinned.projectId
	) {
		unavailable();
	}
	return reply;
}
