import { createHash, createPrivateKey, createPublicKey } from "node:crypto";

import {
	parseExecutionJson,
	trustedExecutionIssuerSchema,
} from "@meetploy/sandbox-core";

import { loadScopedExecutionRequestSigner } from "./execution-request-signer-bindings.js";

import type {
	ExecutionRegistrationPlatformSigner,
	TrustedExecutionIssuer,
} from "@meetploy/sandbox-core";

export function scopedRequestSignerForIssuer(
	raw: unknown,
): ExecutionRegistrationPlatformSigner {
	try {
		const issuer = trustedExecutionIssuerSchema.parse(raw);
		const candidates = issuer.publicMetadata.keys.filter(
			(key) =>
				key.status === "active" &&
				key.role === "platform-request" &&
				key.keyId === issuer.publicMetadata.requestKeyId,
		);
		if (issuer.status !== "active" || candidates.length !== 1) {
			throw Error("unavailable");
		}
		const key = candidates[0];
		const { publicKey, ...identity } = key;
		const expected = {
			requestPrivateKeyRef: issuer.publicMetadata.requestPrivateKeyRef,
			scope: {
				organizationId: issuer.organizationId,
				projectId: issuer.projectId,
				trustedBackendOwnerId: issuer.trustedBackendOwnerId,
				backendPrincipalId: issuer.backendPrincipalId,
				backendDeploymentId: issuer.backendDeploymentId,
			},
			key: {
				...identity,
				role: "platform-request" as const,
				status: "active" as const,
				publicKeySha256: createHash("sha256")
					.update(
						createPublicKey(publicKey).export({ type: "spki", format: "der" }),
					)
					.digest("hex"),
			},
		};
		loadScopedExecutionRequestSigner(expected);
		// Existing privateKey interface stays server-internal; each use resolves current server authority again.
		return Object.freeze(
			Object.defineProperty(
				{
					issuerId: key.issuerId,
					keyId: key.keyId,
					keyRevision: key.keyRevision,
					registryRevision: key.registryRevision,
				},
				"privateKey",
				{
					enumerable: false,
					get: () => loadScopedExecutionRequestSigner(expected).privateKey,
				},
			) as ExecutionRegistrationPlatformSigner,
		);
	} catch {
		throw Error("REQUEST_SIGNER_BINDING_UNAVAILABLE");
	}
}
function originalCleanupPrivateKey(
	issuer: TrustedExecutionIssuer,
	publicKey: string,
): string {
	const raw = process.env.PLOY_EXECUTION_REQUEST_SIGNERS_JSON;
	if (!raw || Buffer.byteLength(raw, "utf8") > 262144) {
		throw Error("REQUEST_SIGNER_BINDING_UNAVAILABLE");
	}
	const value = parseExecutionJson(raw);
	const ref = issuer.publicMetadata.requestPrivateKeyRef;
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		!Object.hasOwn(value, ref)
	) {
		throw Error("REQUEST_SIGNER_BINDING_UNAVAILABLE");
	}
	const material = (value as Record<string, unknown>)[ref];
	if (typeof material !== "string" || material.length > 4096) {
		throw Error("REQUEST_SIGNER_BINDING_UNAVAILABLE");
	}
	const key = createPrivateKey(material);
	if (
		key.asymmetricKeyType !== "ed25519" ||
		!createPublicKey(key)
			.export({ type: "spki", format: "der" })
			.equals(
				createPublicKey(publicKey).export({ type: "spki", format: "der" }),
			)
	) {
		throw Error("REQUEST_SIGNER_BINDING_UNAVAILABLE");
	}
	return material;
}
/** Original cleanup authentication only; callers must already bind the exact READ/STOP/erase actor. Never use for growth. */
export function originalCleanupRequestSignerForIssuer(
	raw: unknown,
): ExecutionRegistrationPlatformSigner {
	try {
		const issuer = trustedExecutionIssuerSchema.parse(raw);
		const keys = issuer.publicMetadata.keys.filter(
			(key) =>
				key.status === "active" &&
				key.role === "platform-request" &&
				key.keyId === issuer.publicMetadata.requestKeyId,
		);
		if (keys.length !== 1) {
			throw Error("unavailable");
		}
		const key = keys[0];
		originalCleanupPrivateKey(issuer, key.publicKey);
		return Object.freeze(
			Object.defineProperty(
				{
					issuerId: key.issuerId,
					keyId: key.keyId,
					keyRevision: key.keyRevision,
					registryRevision: key.registryRevision,
				},
				"privateKey",
				{
					enumerable: false,
					get: () => {
						try {
							return originalCleanupPrivateKey(issuer, key.publicKey);
						} catch {
							throw Error("REQUEST_SIGNER_BINDING_UNAVAILABLE");
						}
					},
				},
			),
		) as ExecutionRegistrationPlatformSigner;
	} catch {
		throw Error("REQUEST_SIGNER_BINDING_UNAVAILABLE");
	}
}
