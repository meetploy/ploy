import { createHash, createPrivateKey, createPublicKey } from "node:crypto";

import { trustedExecutionIssuerSchema } from "@/execution-ledger.js";
import {
	resourceOwnerGrantSchema,
	makeResourceOwnerCertification,
	resourceOwnerProjectionFromFacts,
} from "@/execution-resource-owner.js";

/** PUBLIC SYNTHETIC metadata only. Never install as a real grant. */
export function resourceOwnerFixture() {
	const recipeHash = "sha256:" + "c".repeat(64),
		templateName = `ploy-project-${recipeHash.slice(7, 55)}`;
	const grant = resourceOwnerGrantSchema.parse({
		version: 1,
		grantId: "PUBLIC-grant",
		revision: 1,
		status: "active",
		organizationId: "PUBLIC-org",
		projectId: "PUBLIC-project",
		policyRevision: 7,
		approvedBy: {
			userId: "PUBLIC-manager",
			membershipId: "PUBLIC-member",
			membershipUpdatedAt: "2026-11-04T00:00:00.000Z",
			role: "owner",
		},
		backend: {
			issuerId: "PUBLIC-issuer",
			trustedBackendOwnerId: "PUBLIC-operator",
			backendPrincipalId: "PUBLIC-principal",
			backendDeploymentId: "PUBLIC-deployment",
			canonicalBackendOrigin: "https://backend.example.invalid",
			signer: {
				issuerId: "PUBLIC-issuer",
				keyId: "PUBLIC-key",
				keyRevision: 1,
				publicKeySha256: "a".repeat(64),
			},
		},
		native: {
			provider: "boat",
			accountId: "PUBLIC-native-user",
			organizationId: "team_PUBLIC",
			templateName,
			templateSnapshotId: "PUBLIC-snapshot",
		},
		resources: {
			databaseBindings: [
				{
					bindingId: "PUBLIC-db-binding",
					bindingName: "DB",
					databaseId: "PUBLIC-db",
				},
			],
			cacheBindings: [
				{
					bindingId: "PUBLIC-cache-binding",
					bindingName: "CACHE",
					cacheId: "PUBLIC-cache",
				},
			],
			cronBindings: [{ bindingId: "PUBLIC-cron", bindingName: "MAINTAIN" }],
		},
	});
	const facts = {
		organizationId: grant.organizationId,
		projectId: grant.projectId,
		organizationStatus: "active",
		projectStatus: "active",
		deploymentId: grant.backend.backendDeploymentId,
		deploymentStatus: "success",
		primaryHost: "backend.example.invalid",
		policy: {
			revision: grant.policyRevision,
			provider: "boat",
			sourceKind: "boat-setup",
			templateName: grant.native.templateName,
			templateSnapshotId: grant.native.templateSnapshotId,
			disabled: false,
			provenance: {
				operationId: "PUBLIC-operation",
				recipeHash,
				templateName,
				templateSnapshotId: grant.native.templateSnapshotId,
				executionResourceOwnerGrant: grant,
				unrelated: "preserved",
			},
		},
		membership: { ...grant.approvedBy },
		resources: {
			databaseBindings: grant.resources.databaseBindings.map((binding) => ({
				...binding,
				ownerOrganizationId: grant.organizationId,
			})),
			cacheBindings: grant.resources.cacheBindings.map((binding) => ({
				...binding,
				ownerOrganizationId: grant.organizationId,
			})),
			cronBindings: grant.resources.cronBindings,
		},
	};
	return { grant, facts };
}
export function resourceOwnerIssuerFixture() {
	const { grant, facts } = resourceOwnerFixture();
	const key = createPublicKey(
		createPrivateKey({
			key: Buffer.concat([
				Buffer.from("302e020100300506032b657004220420", "hex"),
				Buffer.alloc(32, 0x23),
			]),
			format: "der",
			type: "pkcs8",
		}),
	);
	const publicKey = key.export({ format: "pem", type: "spki" }).toString();
	grant.backend.signer.publicKeySha256 = createHash("sha256")
		.update(key.export({ format: "der", type: "spki" }))
		.digest("hex");
	const certificate = makeResourceOwnerCertification(
		resourceOwnerProjectionFromFacts(facts, grant),
		1000,
	);
	const common = {
		issuerRevision: 1,
		keyRevision: 1,
		registryRevision: 1,
		backendDeploymentId: grant.backend.backendDeploymentId,
		organizationId: grant.organizationId,
		projectId: grant.projectId,
		delegationHash: "b".repeat(64),
		publicKey,
		status: "active",
	};
	const issuer = trustedExecutionIssuerSchema.parse({
		id: grant.backend.issuerId,
		organizationId: grant.organizationId,
		projectId: grant.projectId,
		trustedBackendOwnerId: grant.backend.trustedBackendOwnerId,
		backendPrincipalId: grant.backend.backendPrincipalId,
		backendDeploymentId: grant.backend.backendDeploymentId,
		issuerRevision: 1,
		keyRevision: 1,
		publicKey,
		certifiedResourceOwnerScopeHash:
			certificate.scope.certifiedResourceOwnerScopeHash,
		status: "active",
		publicMetadata: {
			schemaVersion: 2,
			backendOrigin: grant.backend.canonicalBackendOrigin,
			delegationHash: common.delegationHash,
			keys: [
				{
					...common,
					issuerId: grant.backend.issuerId,
					keyId: grant.backend.signer.keyId,
					role: "backend-response",
				},
				{
					...common,
					issuerId: "PUBLIC-platform",
					keyId: "PUBLIC-platform-key",
					role: "platform-request",
				},
			],
			requestKeyId: "PUBLIC-platform-key",
			requestPrivateKeyRef: "PUBLIC-server-key",
		},
	});
	return { issuer, grant, facts };
}
