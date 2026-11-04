import { createHash, createPrivateKey, sign } from "node:crypto";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import { executionAssertionSchema } from "./execution-control.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";
import {
	rootTransportContextSchema,
	rootTransportEnvelopeSchema,
	rootRecipientEvidenceHash,
	verifyPlatformRootRecipientEvidence,
} from "./execution-root-transport.js";

import type { ControllerReadyEvidence } from "./execution-proof-contract.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";
import type {
	RootTransportContext,
	RootTransportEnvelope,
} from "./execution-root-transport.js";

const f = executionAssertionSchema.shape;
export const platformRootTransportProvisionGrantSchema = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("platform-root-transport-provision"),
		purpose: z.literal("execution-root-transport"),
		audience: z.string().min(1).max(256),
		platformIssuerId: f.issuerId,
		keyId: f.keyId,
		keyRevision: f.keyRevision,
		registryRevision: f.registryRevision,
		backendDeploymentId: f.issuerId,
		context: rootTransportContextSchema,
		recipientEvidenceHash: f.contentHash,
		envelopeHash: f.contentHash,
		issuedAt: f.issuedAt,
		expiresAt: f.expiresAt,
		signature: f.signature.refine(
			(v) => Buffer.from(v, "base64url").toString("base64url") === v,
		),
	})
	.strict()
	.refine(
		(v) =>
			v.audience === `ploy:root-transport:${v.backendDeploymentId}:v1` &&
			v.expiresAt > v.issuedAt &&
			v.expiresAt - v.issuedAt <= 30000 &&
			v.expiresAt <= v.context.target.originalExecutionExpiresAt,
		{ message: "Invalid provision grant window or audience" },
	);
export type PlatformRootTransportProvisionGrant = z.infer<
	typeof platformRootTransportProvisionGrantSchema
>;
function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_ROOT_PROVISION_INVALID");
}
function data(raw: unknown): unknown {
	if (typeof raw === "string" && Buffer.byteLength(raw) > 65536) {
		return invalid();
	}
	const v = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	if (executionSignedBytes(v).length > 65536) {
		return invalid();
	}
	return v;
}
export function rootTransportProvisionEnvelopeHash(raw: unknown): string {
	const envelope = rootTransportEnvelopeSchema.parse(data(raw));
	return createHash("sha256")
		.update(
			executionSignedBytes({
				domain: "ploy-execution:root-transport-provision-envelope:v1",
				value: envelope,
			}),
		)
		.digest("hex");
}
/** Crypto signing primitive ONLY, not an envelope-authoring API. Actual host producer must OWN its RAM ticket/provision intent+sealed full envelope; no caller-envelope/hash laundering. */
export function signPlatformRootTransportProvisionGrant(
	raw: unknown,
	privateKey: string,
): PlatformRootTransportProvisionGrant {
	try {
		const input = data(raw);
		if (
			!input ||
			typeof input !== "object" ||
			Array.isArray(input) ||
			"signature" in input ||
			privateKey.length > 4096
		) {
			return invalid();
		}
		const value = platformRootTransportProvisionGrantSchema.parse({
				...input,
				signature: "A".repeat(86),
			}),
			key = createPrivateKey(privateKey);
		if (key.asymmetricKeyType !== "ed25519") {
			return invalid();
		}
		const { signature: _signature, ...body } = value;
		value.signature = sign(null, executionSignedBytes(body), key).toString(
			"base64url",
		);
		return platformRootTransportProvisionGrantSchema.parse(value);
	} catch {
		return invalid();
	}
}
/** Pure sender-authentication verification ONLY. Root still needs its OWN original 30s wall/mono window and exclusive durable intent through decrypt/fsync; not an install/effect permit. */
export function verifyPlatformRootTransportProvisionGrant(
	raw: unknown,
	rawEnvelope: RootTransportEnvelope,
	expected: RootTransportContext,
	rawRecipientEvidence: unknown,
	ready: ControllerReadyEvidence,
	rawTrust: ExecutionRegistrationPublicTrust,
	now: number,
): PlatformRootTransportProvisionGrant {
	try {
		const grant = platformRootTransportProvisionGrantSchema.parse(data(raw)),
			envelope = rootTransportEnvelopeSchema.parse(data(rawEnvelope)),
			context = rootTransportContextSchema.parse(data(expected));
		const evidence = verifyPlatformRootRecipientEvidence(
			rawRecipientEvidence,
			context,
			ready,
			rawTrust,
			now,
		);
		executionSignedBytes(rawTrust);
		const trust = executionRegistrationPublicTrustSchema.parse(rawTrust);
		if (
			!Number.isSafeInteger(now) ||
			now < grant.issuedAt ||
			now >= grant.expiresAt ||
			grant.issuedAt < evidence.issuedAt ||
			grant.expiresAt > evidence.expiresAt ||
			grant.expiresAt > evidence.observation.observedAt + 30000 ||
			!executionSignedBytes(grant.context).equals(
				executionSignedBytes(context),
			) ||
			!executionSignedBytes(envelope.context).equals(
				executionSignedBytes(context),
			) ||
			grant.recipientEvidenceHash !== rootRecipientEvidenceHash(evidence) ||
			envelope.recipientEvidenceHash !== grant.recipientEvidenceHash ||
			grant.envelopeHash !== rootTransportProvisionEnvelopeHash(envelope) ||
			grant.backendDeploymentId !== evidence.backendDeploymentId ||
			grant.platformIssuerId !== evidence.platformIssuerId ||
			grant.keyId !== evidence.keyId ||
			grant.keyRevision !== evidence.keyRevision ||
			grant.registryRevision !== evidence.registryRevision
		) {
			return invalid();
		}
		const keys = trust.keys.filter(
			(k) =>
				k.status === "active" &&
				k.role === "controller-evidence" &&
				k.issuerId === grant.platformIssuerId &&
				k.keyId === grant.keyId &&
				k.keyRevision === grant.keyRevision &&
				k.registryRevision === grant.registryRevision,
		);
		const { signature, ...body } = grant;
		if (
			keys.length !== 1 ||
			!verifyExecutionSignature(body, signature, keys[0].publicKey)
		) {
			return invalid();
		}
		return grant;
	} catch {
		return invalid();
	}
}
