import { z } from "zod";

const id = z
	.string()
	.min(1)
	.max(256)
	.refine((value) =>
		Array.from(value).every((character) => {
			const point = character.codePointAt(0) ?? 0;
			return point >= 32 && point !== 127;
		}),
	);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const requestSignerScopeSchema = z
	.object({
		organizationId: id,
		projectId: id,
		trustedBackendOwnerId: id,
		backendPrincipalId: id,
		backendDeploymentId: id,
	})
	.strict();
export const publicRequestSignerIdentitySchema = z
	.object({
		issuerId: id,
		issuerRevision: revision,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		role: z.literal("platform-request"),
		publicKeySha256: hash,
		backendDeploymentId: id,
		organizationId: id,
		projectId: id,
		delegationHash: hash,
		status: z.enum(["active", "revoked"]),
	})
	.strict();
export const requestSignerBindingSchema = z
	.object({
		bindingId: id,
		bindingRevision: revision,
		requestPrivateKeyRef: id,
		scope: requestSignerScopeSchema,
		key: publicRequestSignerIdentitySchema,
	})
	.strict()
	.refine(
		(v) =>
			v.scope.organizationId === v.key.organizationId &&
			v.scope.projectId === v.key.projectId &&
			v.scope.backendDeploymentId === v.key.backendDeploymentId,
		{ message: "Request signer binding scope mismatch" },
	);
export const requestSignerBindingsSchema = z
	.object({
		version: z.literal(1),
		bindings: z.array(requestSignerBindingSchema).max(512),
	})
	.strict()
	.refine(
		(v) =>
			new Set(v.bindings.map((b) => b.bindingId)).size === v.bindings.length,
		{ message: "Duplicate request signer binding" },
	);
export const requestSignerSelectorSchema = z
	.object({ organizationId: id, projectId: id, bindingId: id.optional() })
	.strict();
export const requestSignerPublicContextSchema = z
	.object({
		observedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
		requestPrivateKeyRef: id,
		key: publicRequestSignerIdentitySchema,
		scope: requestSignerScopeSchema,
		bindingId: id,
		bindingRevision: revision,
	})
	.strict()
	.refine(
		(v) =>
			v.key.status === "active" &&
			v.scope.organizationId === v.key.organizationId &&
			v.scope.projectId === v.key.projectId &&
			v.scope.backendDeploymentId === v.key.backendDeploymentId,
		{ message: "Request signer context unavailable" },
	);
export const expectedRequestSignerSchema = z
	.object({
		requestPrivateKeyRef: id,
		key: publicRequestSignerIdentitySchema,
		scope: requestSignerScopeSchema,
		bindingId: id.optional(),
		bindingRevision: revision.optional(),
		observedAt: z.number().int().nonnegative().optional(),
	})
	.strict();
export type RequestSignerScope = z.infer<typeof requestSignerScopeSchema>;
export type PublicRequestSignerIdentity = z.infer<
	typeof publicRequestSignerIdentitySchema
>;
export type RequestSignerSelector = z.infer<typeof requestSignerSelectorSchema>;
export type RequestSignerPublicContext = z.infer<
	typeof requestSignerPublicContextSchema
>;
export type ExpectedRequestSigner = z.infer<typeof expectedRequestSignerSchema>;
export type RequestSignerBinding = z.infer<typeof requestSignerBindingSchema>;
