import { createHash, createPublicKey } from "node:crypto";

import { z } from "zod";

import { executionCanonicalHash } from "./execution-authority.js";
import {
	trustedExecutionIssuerSchema,
	executionControllerRecipeSchema,
} from "./execution-ledger.js";

const id = z
	.string()
	.min(1)
	.max(256)
	.refine((value) =>
		[...value].every((character) => {
			const code = character.charCodeAt(0);
			return code > 31 && code !== 127;
		}),
	);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const origin = z
	.string()
	.max(2048)
	.refine((value) => {
		try {
			const url = new URL(value);
			return (
				url.protocol === "https:" &&
				url.origin === value &&
				!url.username &&
				!url.password
			);
		} catch {
			return false;
		}
	});
export const resourceOwnerMembershipSchema = z
	.object({
		userId: id,
		membershipId: id,
		membershipUpdatedAt: z.iso.datetime(),
		role: z.enum(["owner", "admin"]),
	})
	.strict();
export const resourceOwnerScopeSchema = z
	.object({
		organizationId: id,
		projectId: id,
		issuerId: id,
		trustedBackendOwnerId: id,
		backendPrincipalId: id,
		backendDeploymentId: id,
	})
	.strict();
export const resourceOwnerSignerSchema = z
	.object({
		issuerId: id,
		keyId: id,
		keyRevision: revision,
		publicKeySha256: hash,
	})
	.strict();
const databaseBinding = z
	.object({ bindingId: id, bindingName: id, databaseId: id })
	.strict();
const cacheBinding = z
	.object({ bindingId: id, bindingName: id, cacheId: id })
	.strict();
const cronBinding = z.object({ bindingId: id, bindingName: id }).strict();
function orderedBindings<T extends { bindingId: string; bindingName: string }>(
	values: T[],
): boolean {
	return (
		new Set(values.map((value) => value.bindingId)).size === values.length &&
		new Set(values.map((value) => value.bindingName)).size === values.length &&
		values.every(
			(value, index) =>
				index === 0 || values[index - 1].bindingId < value.bindingId,
		)
	);
}
export const resourceOwnerBindingsSchema = z
	.object({
		databaseBindings: z.array(databaseBinding).max(100).refine(orderedBindings),
		cacheBindings: z.array(cacheBinding).max(100).refine(orderedBindings),
		cronBindings: z.array(cronBinding).max(100).refine(orderedBindings),
	})
	.strict();
const native = z
	.object({
		provider: z.literal("boat"),
		accountId: id,
		organizationId: id,
		templateName: id,
		templateSnapshotId: id,
	})
	.strict();
export const resourceOwnerGrantSchema = z
	.object({
		version: z.literal(1),
		grantId: id,
		revision,
		status: z.enum(["active", "revoked"]),
		organizationId: id,
		projectId: id,
		policyRevision: revision,
		approvedBy: resourceOwnerMembershipSchema,
		backend: z
			.object({
				issuerId: id,
				trustedBackendOwnerId: id,
				backendPrincipalId: id,
				backendDeploymentId: id,
				canonicalBackendOrigin: origin,
				signer: resourceOwnerSignerSchema,
			})
			.strict(),
		native,
		resources: resourceOwnerBindingsSchema,
	})
	.strict()
	.refine((value) => value.backend.issuerId === value.backend.signer.issuerId);
export type ResourceOwnerGrant = z.infer<typeof resourceOwnerGrantSchema>;
export const resourceOwnerProjectionSchema = z
	.object({
		version: z.literal(1),
		grantId: id,
		grantRevision: revision,
		scope: resourceOwnerScopeSchema,
		membership: resourceOwnerMembershipSchema,
		policy: z
			.object({
				revision,
				provider: z.literal("boat"),
				sourceKind: z.literal("boat-setup"),
				templateName: id,
				templateSnapshotId: id,
			})
			.strict(),
		backendOrigin: origin,
		backendSigner: resourceOwnerSignerSchema,
		native,
		resources: z
			.object({
				databaseBindings: z
					.array(databaseBinding.extend({ ownerOrganizationId: id }))
					.max(100)
					.refine(orderedBindings),
				cacheBindings: z
					.array(cacheBinding.extend({ ownerOrganizationId: id }))
					.max(100)
					.refine(orderedBindings),
				cronBindings: z.array(cronBinding).max(100).refine(orderedBindings),
			})
			.strict(),
	})
	.strict()
	.refine(
		(value) =>
			value.scope.issuerId === value.backendSigner.issuerId &&
			value.policy.templateName === value.native.templateName &&
			value.policy.templateSnapshotId === value.native.templateSnapshotId &&
			[
				...value.resources.databaseBindings,
				...value.resources.cacheBindings,
			].every(
				(binding) => binding.ownerOrganizationId === value.scope.organizationId,
			),
	);
export type ResourceOwnerProjection = z.infer<
	typeof resourceOwnerProjectionSchema
>;
export function resourceOwnerCertificationHash(raw: unknown): string {
	return executionCanonicalHash(
		"execution-resource-owner-certification-v1",
		resourceOwnerProjectionSchema.parse(raw),
	);
}
export const resourceOwnerCertificationSchema = z
	.object({
		observedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
		scope: resourceOwnerScopeSchema.extend({
			certifiedResourceOwnerScopeHash: hash,
		}),
		grantId: id,
		grantRevision: revision,
		policyRevision: revision,
		backendOrigin: origin,
		backendPublicKeySha256: hash,
		status: z.literal("active"),
		projection: resourceOwnerProjectionSchema,
	})
	.strict()
	.refine((value) => {
		const projection = value.projection;
		const { certifiedResourceOwnerScopeHash, ...scope } = value.scope;
		return (
			executionCanonicalHash("resource-owner-scope", scope) ===
				executionCanonicalHash("resource-owner-scope", projection.scope) &&
			certifiedResourceOwnerScopeHash ===
				resourceOwnerCertificationHash(projection) &&
			value.grantId === projection.grantId &&
			value.grantRevision === projection.grantRevision &&
			value.policyRevision === projection.policy.revision &&
			value.backendOrigin === projection.backendOrigin &&
			value.backendPublicKeySha256 === projection.backendSigner.publicKeySha256
		);
	});
export type ResourceOwnerCertification = z.infer<
	typeof resourceOwnerCertificationSchema
>;
export function makeResourceOwnerCertification(
	raw: unknown,
	observedAt: number,
): ResourceOwnerCertification {
	const projection = resourceOwnerProjectionSchema.parse(raw);
	return resourceOwnerCertificationSchema.parse({
		observedAt,
		scope: {
			...projection.scope,
			certifiedResourceOwnerScopeHash:
				resourceOwnerCertificationHash(projection),
		},
		grantId: projection.grantId,
		grantRevision: projection.grantRevision,
		policyRevision: projection.policy.revision,
		backendOrigin: projection.backendOrigin,
		backendPublicKeySha256: projection.backendSigner.publicKeySha256,
		status: "active",
		projection,
	});
}

const platformFactsSchema = z
	.object({
		organizationId: id,
		projectId: id,
		organizationStatus: z.literal("active"),
		projectStatus: z.literal("active"),
		deploymentId: id,
		deploymentStatus: z.literal("success"),
		primaryHost: z.string().min(1).max(2048),
		policy: z
			.object({
				revision,
				provider: z.literal("boat"),
				sourceKind: z.literal("boat-setup"),
				templateName: id,
				templateSnapshotId: id,
				disabled: z.literal(false),
				provenance: z.record(z.string(), z.unknown()).nullable(),
			})
			.strict(),
		membership: resourceOwnerMembershipSchema,
		resources: z
			.object({
				databaseBindings: z
					.array(databaseBinding.extend({ ownerOrganizationId: id }))
					.max(100)
					.refine(orderedBindings),
				cacheBindings: z
					.array(cacheBinding.extend({ ownerOrganizationId: id }))
					.max(100)
					.refine(orderedBindings),
				cronBindings: z.array(cronBinding).max(100).refine(orderedBindings),
			})
			.strict(),
	})
	.strict();
export function resourceOwnerPlatformOrigin(host: string): string {
	const url = new URL(host.includes("://") ? host : `https://${host}`);
	if (
		url.protocol !== "https:" ||
		url.pathname !== "/" ||
		url.search ||
		url.hash ||
		url.username ||
		url.password
	) {
		throw Error("RESOURCE_OWNER_CERTIFICATION_DENIED");
	}
	return origin.parse(url.origin);
}
/** Validates a stored grant against actual platform rows; provider identity is checked separately. */
export function resourceOwnerProjectionFromFacts(
	rawFacts: unknown,
	rawGrant: unknown,
): ResourceOwnerProjection {
	const facts = platformFactsSchema.parse(rawFacts),
		grant = resourceOwnerGrantSchema.parse(rawGrant);
	const resources = {
		databaseBindings: facts.resources.databaseBindings.map(
			({ ownerOrganizationId: _owner, ...binding }) => binding,
		),
		cacheBindings: facts.resources.cacheBindings.map(
			({ ownerOrganizationId: _owner, ...binding }) => binding,
		),
		cronBindings: facts.resources.cronBindings,
	};
	const same = (a: unknown, b: unknown) =>
		executionCanonicalHash("resource-owner-facts", a) ===
		executionCanonicalHash("resource-owner-facts", b);
	if (
		grant.status !== "active" ||
		facts.organizationId !== grant.organizationId ||
		facts.projectId !== grant.projectId ||
		facts.deploymentId !== grant.backend.backendDeploymentId ||
		facts.policy.revision !== grant.policyRevision ||
		resourceOwnerPlatformOrigin(facts.primaryHost) !==
			grant.backend.canonicalBackendOrigin ||
		facts.policy.templateName !== grant.native.templateName ||
		facts.policy.templateSnapshotId !== grant.native.templateSnapshotId ||
		!same(facts.membership, grant.approvedBy) ||
		!same(resources, grant.resources)
	) {
		throw Error("RESOURCE_OWNER_CERTIFICATION_DENIED");
	}
	return resourceOwnerProjectionSchema.parse({
		version: 1,
		grantId: grant.grantId,
		grantRevision: grant.revision,
		scope: {
			organizationId: facts.organizationId,
			projectId: facts.projectId,
			issuerId: grant.backend.issuerId,
			trustedBackendOwnerId: grant.backend.trustedBackendOwnerId,
			backendPrincipalId: grant.backend.backendPrincipalId,
			backendDeploymentId: facts.deploymentId,
		},
		membership: facts.membership,
		policy: {
			revision: facts.policy.revision,
			provider: facts.policy.provider,
			sourceKind: facts.policy.sourceKind,
			templateName: facts.policy.templateName,
			templateSnapshotId: facts.policy.templateSnapshotId,
		},
		backendOrigin: resourceOwnerPlatformOrigin(facts.primaryHost),
		backendSigner: grant.backend.signer,
		native: grant.native,
		resources: facts.resources,
	});
}
export function assertCurrentResourceOwnerIssuer(
	rawIssuer: unknown,
	rawFacts: unknown,
): void {
	const facts = platformFactsSchema.parse(rawFacts);
	const grant = resourceOwnerGrantSchema.parse(
		facts.policy.provenance?.executionResourceOwnerGrant,
	);
	assertResourceOwnerIssuerProjection(
		rawIssuer,
		resourceOwnerProjectionFromFacts(facts, grant),
	);
}
function assertResourceOwnerIssuerProjection(
	rawIssuer: unknown,
	projection: ResourceOwnerProjection,
): void {
	const issuer = trustedExecutionIssuerSchema.parse(rawIssuer),
		expected = projection.scope;
	const selected = issuer.publicMetadata.keys.filter(
		(key) =>
			key.role === "backend-response" &&
			key.status === "active" &&
			key.issuerId === expected.issuerId &&
			key.issuerRevision === issuer.issuerRevision &&
			key.keyId === projection.backendSigner.keyId &&
			key.keyRevision === projection.backendSigner.keyRevision &&
			key.keyRevision === issuer.keyRevision,
	);
	const fingerprint = (pem: string) =>
		createHash("sha256")
			.update(createPublicKey(pem).export({ type: "spki", format: "der" }))
			.digest("hex");
	if (
		issuer.status !== "active" ||
		issuer.id !== expected.issuerId ||
		issuer.organizationId !== expected.organizationId ||
		issuer.projectId !== expected.projectId ||
		issuer.trustedBackendOwnerId !== expected.trustedBackendOwnerId ||
		issuer.backendPrincipalId !== expected.backendPrincipalId ||
		issuer.backendDeploymentId !== expected.backendDeploymentId ||
		issuer.publicMetadata.backendOrigin !== projection.backendOrigin ||
		issuer.certifiedResourceOwnerScopeHash !==
			resourceOwnerCertificationHash(projection) ||
		selected.length !== 1 ||
		fingerprint(selected[0].publicKey) !==
			projection.backendSigner.publicKeySha256 ||
		fingerprint(issuer.publicKey) !== projection.backendSigner.publicKeySha256
	) {
		throw Error("RESOURCE_OWNER_CERTIFICATION_DENIED");
	}
}
export function assertResourceOwnerCertificateIssuer(
	rawIssuer: unknown,
	rawCertificate: unknown,
): void {
	const certificate = resourceOwnerCertificationSchema.parse(rawCertificate);
	assertResourceOwnerIssuerProjection(rawIssuer, certificate.projection);
}
/** Ordinary policy writers may preserve, never mint/reset, the server-only approval namespace. */
export function preserveResourceOwnerGrantProvenance(
	proposed: Record<string, unknown> | null,
	previous: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
	const key = "executionResourceOwnerGrant";
	const descriptors = (
		value: Record<string, unknown> | null | undefined,
	): Record<string, PropertyDescriptor> => {
		if (value === null || value === undefined) {
			return {};
		}
		if (
			Object.getPrototypeOf(value) !== Object.prototype &&
			Object.getPrototypeOf(value) !== null
		) {
			throw Error("RESOURCE_OWNER_GRANT_RESERVED");
		}
		const fields = Object.getOwnPropertyDescriptors(value);
		if (Object.values(fields).some((field) => !Object.hasOwn(field, "value"))) {
			throw Error("RESOURCE_OWNER_GRANT_RESERVED");
		}
		return fields;
	};
	const next = descriptors(proposed),
		old = descriptors(previous);
	if (
		Object.hasOwn(next, key) &&
		(!Object.hasOwn(old, key) ||
			executionCanonicalHash(
				"resource-owner-reserved-provenance",
				next[key].value,
			) !==
				executionCanonicalHash(
					"resource-owner-reserved-provenance",
					old[key].value,
				))
	) {
		throw Error("RESOURCE_OWNER_GRANT_RESERVED");
	}
	if (proposed === null && !Object.hasOwn(old, key)) {
		return null;
	}
	const result = Object.fromEntries(
		Object.entries(next).map(([name, descriptor]) => [name, descriptor.value]),
	);
	if (Object.hasOwn(old, key)) {
		Object.defineProperty(result, key, {
			value: old[key].value,
			configurable: true,
			enumerable: true,
			writable: true,
		});
	}
	return result;
}
/** Managed names are append-only under trusted platform/provider-admin scope, not provider immutable-create proof. */
export function assertManagedResourceOwnerTemplate(raw: {
	templateName: unknown;
	templateSnapshotId: unknown;
	provenance: unknown;
}): void {
	const provenance = raw.provenance as Record<string, unknown> | null;
	if (
		!provenance ||
		typeof provenance.recipeHash !== "string" ||
		!/^sha256:[a-f0-9]{64}$/.test(provenance.recipeHash) ||
		typeof provenance.operationId !== "string" ||
		!provenance.operationId ||
		raw.templateName !== `ploy-project-${provenance.recipeHash.slice(7, 55)}` ||
		provenance.templateName !== raw.templateName ||
		provenance.templateSnapshotId !== raw.templateSnapshotId
	) {
		throw Error("RESOURCE_OWNER_TEMPLATE_NOT_MANAGED");
	}
}
export const resourceOwnerPinMetadataSchema = z
	.object({
		observedAt: z.number().int().nonnegative(),
		organizationId: id,
		projectId: id,
		backendDeploymentId: id,
		provider: z.literal("boat"),
		sourceKind: z.literal("boat-setup"),
		accountId: id,
		nativeOrganizationId: id,
		templateName: id,
		templateSnapshotId: id,
		platformControllerSha256: hash,
		grantId: id,
		grantRevision: revision,
		policyRevision: revision,
		recipe: executionControllerRecipeSchema,
	})
	.strict()
	.refine(
		(value) =>
			value.recipe.providerOrg === value.nativeOrganizationId &&
			value.recipe.template === value.templateName &&
			value.recipe.snapshotId === value.templateSnapshotId &&
			value.recipe.platformControllerSha256 === value.platformControllerSha256,
	);
export type ResourceOwnerPinMetadata = z.infer<
	typeof resourceOwnerPinMetadataSchema
>;
