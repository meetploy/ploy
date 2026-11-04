import { performance } from "node:perf_hooks";

import { z } from "zod";

import { executionAuthorityKeySchema } from "@meetploy/sandbox-core";

const id = z.string().min(1).max(256);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const executionSourceScopeSchema = z
	.object({
		organizationId: id,
		projectId: id,
		issuerId: id,
		trustedBackendOwnerId: id,
		backendPrincipalId: id,
		backendDeploymentId: id,
	})
	.strict();
const origin = z.string().refine((value) => {
	try {
		const parsed = new URL(value);
		return (
			parsed.protocol === "https:" &&
			parsed.origin === value &&
			!parsed.username &&
			!parsed.password
		);
	} catch {
		return false;
	}
});
const bindingSchema = z
	.object({ scope: executionSourceScopeSchema, origin, credentialRef: id })
	.strict();
const observersSchema = z
	.object({ version: z.literal(1), bindings: z.array(bindingSchema).max(512) })
	.strict();
const publicKeySchema = executionAuthorityKeySchema
	.omit({ publicKey: true })
	.extend({ publicKeySha256: hash })
	.strict();
export const executionSourceIdentitySchema = z
	.object({
		observedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
		currentHead: hash,
		policyRevision: revision,
		policyRevisionSource: z.literal("AuthorityControlState.revision"),
		policyHash: hash,
		canonicalBackendOrigin: origin,
		scope: executionSourceScopeSchema,
		issuerRevision: revision,
		keyRevision: revision,
		delegationHash: hash,
		status: z.literal("active"),
		keys: z.array(publicKeySchema).min(1).max(64),
		configuredBackendSigner: z
			.object({
				issuerId: id,
				keyId: id,
				keyRevision: revision,
				publicKeySha256: hash,
			})
			.strict(),
		unavailableFields: z.tuple([
			z.literal("scope.certifiedResourceOwnerScopeHash"),
		]),
	})
	.strict();
export type ExecutionSourceScope = z.infer<typeof executionSourceScopeSchema>;
export type ExecutionSourceIdentity = z.infer<
	typeof executionSourceIdentitySchema
>;
const FAILURE = "EXECUTION_SOURCE_IDENTITY_UNAVAILABLE";
function deny(): never {
	throw Error(FAILURE);
}
function envJson(name: string): unknown {
	const raw = process.env[name];
	if (!raw || Buffer.byteLength(raw, "utf8") > 262144) {
		deny();
	}
	return JSON.parse(raw);
}
function sameScope(a: ExecutionSourceScope, b: ExecutionSourceScope): boolean {
	return Object.entries(a).every(
		([key, value]) => b[key as keyof ExecutionSourceScope] === value,
	);
}
async function boundedJson(response: Response): Promise<unknown> {
	const size = response.headers.get("content-length");
	if (size !== null && (!/^\d+$/.test(size) || Number(size) > 65536)) {
		deny();
	}
	if (!response.body) {
		deny();
	}
	const reader = response.body.getReader(),
		parts: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) {
				break;
			}
			bytes += chunk.value.byteLength;
			if (bytes > 65536) {
				deny();
			}
			parts.push(chunk.value);
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	return JSON.parse(Buffer.concat(parts).toString("utf8"));
}
/** Server-only fixed-origin observer. Scope and origin must come from the current privileged database projection, never caller metadata. */
export async function readExecutionSourceIdentity(
	rawScope: ExecutionSourceScope,
	actualBackendOrigin: string,
): Promise<ExecutionSourceIdentity> {
	try {
		const scope = executionSourceScopeSchema.parse(rawScope),
			canonicalOrigin = origin.parse(actualBackendOrigin);
		const registry = observersSchema.parse(
			envJson("PLOY_EXECUTION_SOURCE_OBSERVERS_JSON"),
		);
		const bindings = registry.bindings.filter(
			(binding) =>
				sameScope(binding.scope, scope) && binding.origin === canonicalOrigin,
		);
		if (bindings.length !== 1) {
			deny();
		}
		const binding = bindings[0];
		const credentials = envJson(
			"PLOY_EXECUTION_SOURCE_OBSERVER_CREDENTIALS_JSON",
		);
		if (
			!credentials ||
			typeof credentials !== "object" ||
			Array.isArray(credentials) ||
			!Object.hasOwn(credentials, binding.credentialRef)
		) {
			deny();
		}
		const token = (credentials as Record<string, unknown>)[
			binding.credentialRef
		];
		if (
			typeof token !== "string" ||
			!token.length ||
			token.length > 4096 ||
			Array.from(token).some((character) => {
				const n = character.codePointAt(0) ?? 0;
				return n < 33 || n > 126;
			})
		) {
			deny();
		}
		const started = performance.now();
		const response = await fetch(
			new URL("/internal/maintainer/identity", binding.origin),
			{
				method: "GET",
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/json",
				},
				redirect: "error",
				credentials: "omit",
				cache: "no-store",
				signal: AbortSignal.timeout(2000),
			},
		);
		if (
			!response.ok ||
			new URL(response.url || binding.origin).origin !== binding.origin
		) {
			deny();
		}
		const identity = executionSourceIdentitySchema.parse(
			await boundedJson(response),
		);
		const now = Date.now();
		if (
			performance.now() - started >= 2000 ||
			identity.observedAt > now + 1000 ||
			now - identity.observedAt > 5000 ||
			!sameScope(identity.scope, scope) ||
			identity.canonicalBackendOrigin !== binding.origin ||
			identity.configuredBackendSigner.issuerId !== scope.issuerId
		) {
			deny();
		}
		if (
			identity.keys.some(
				(key) =>
					key.organizationId !== scope.organizationId ||
					key.projectId !== scope.projectId ||
					key.backendDeploymentId !== scope.backendDeploymentId ||
					key.delegationHash !== identity.delegationHash,
			)
		) {
			deny();
		}
		const signer = identity.keys.filter(
			(key) =>
				key.role === "backend-response" &&
				key.status === "active" &&
				key.issuerId === scope.issuerId &&
				key.issuerRevision === identity.issuerRevision &&
				key.keyRevision === identity.keyRevision &&
				key.keyId === identity.configuredBackendSigner.keyId &&
				key.keyRevision === identity.configuredBackendSigner.keyRevision &&
				key.publicKeySha256 ===
					identity.configuredBackendSigner.publicKeySha256,
		);
		if (signer.length !== 1) {
			deny();
		}
		return identity;
	} catch {
		return deny();
	}
}
