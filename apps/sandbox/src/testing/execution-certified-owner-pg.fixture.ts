import { createHash, createPublicKey, randomUUID } from "node:crypto";

import { vi } from "vitest";

import {
	boatRecipeProvenance,
	planBoatSetupRecipe,
	sha256,
} from "@/boat-recipe.js";

import {
	db,
	pool,
	tables,
	DeploymentStatus,
	OrganizationRole,
	RepositoryProvider,
} from "@meetploy/db";
import { readResourceOwnerDatabaseSnapshot } from "@meetploy/db/resource-owner-scope";
import { trustedExecutionIssuerSchema } from "@meetploy/sandbox-core";
import { requestSignerBindingsSchema } from "@meetploy/sandbox-core/request-signer-bindings";
import {
	assertCurrentResourceOwnerIssuer,
	resourceOwnerGrantSchema,
	resourceOwnerProjectionFromFacts,
	resourceOwnerCertificationHash,
} from "@meetploy/sandbox-core/resource-owner";

import type { BoatSetupRecipe, BoatRecipeState } from "@/boat-recipe.js";
import type { BoatApi } from "@boatdev/sdk";
import type {
	ExecutionLedgerScope,
	TrustedExecutionIssuer,
	executionControllerRecipeSchema,
} from "@meetploy/sandbox-core";
import type { z } from "zod";

/** PUBLIC synthetic material only. Real DB facts, grant and signer guards stay enabled. */
export function certifiedOwnerPgFixture(
	scope: ExecutionLedgerScope,
	issuer: TrustedExecutionIssuer,
	pins: Pick<
		ExecutionControllerRecipe,
		| "platformControllerSha256"
		| "policyPublicationHash"
		| "configurationPolicyRevision"
	>,
) {
	const target = new URL(process.env.DATABASE_URL ?? "");
	if (
		!["127.0.0.1", "localhost"].includes(target.hostname) ||
		target.pathname !== "/ploytest" ||
		target.search ||
		target.hash
	) {
		throw Error("Owned loopback ploytest fixture required");
	}
	const prefix = `${scope.projectId}-owner`,
		userId = `${prefix}-user`,
		membershipId = `${prefix}-member`,
		repositoryId = `${prefix}-repo`;
	const envNames = [
		"PLOY_EXECUTION_REQUEST_SIGNER_BINDINGS_JSON",
		"PLOY_EXECUTION_REQUEST_SIGNERS_JSON",
		"PLOY_EXECUTION_CONTROLLER_SIGNERS_JSON",
		"PLOY_EXECUTION_CONTROLLER_RECIPES_JSON",
	] as const;
	const previous = new Map(envNames.map((key) => [key, process.env[key]]));
	const accountId = "PUBLIC-fixture-native-account",
		organizationId = "PUBLIC-fixture-native-org";
	const runtime = "export {};\n";
	const recipeInput: BoatSetupRecipe = {
		organizationId: scope.organizationId,
		projectId: scope.projectId,
		operationId: `${prefix}-recipe`,
		sourceKind: "boat-setup",
		boatOrg: organizationId,
		setupScript: "true\n",
		sourceDigest: sha256("true\n"),
		runtimeBundleDigest: sha256(runtime),
		cliVersions: { "PUBLIC-runtime": "1" },
		artifacts: [
			{
				name: "runtime-bundle.mjs",
				contentBase64: Buffer.from(runtime).toString("base64"),
				sha256: sha256(runtime),
			},
		],
	};
	const recipeState: BoatRecipeState = {
		...planBoatSetupRecipe(recipeInput),
		phase: "ready",
		sandboxId: `bx_${randomUUID().replaceAll("-", "")}`,
		snapshotId: "PUBLIC-fixture-snapshot",
		machineDeleted: true,
	};
	const provenance = boatRecipeProvenance(recipeInput, recipeState);
	const recipe: ExecutionControllerRecipe = {
		provider: "boat",
		providerOrg: organizationId,
		template: provenance.templateName,
		snapshotId: provenance.templateSnapshotId,
		machineType: "large",
		...pins,
	};
	const providerApi = {
		me: vi.fn(async () => ({
			ok: true,
			user: {
				id: accountId,
				accountStatus: "active",
				suspended: false,
				closed: false,
			},
		})),
		listOrganizations: vi.fn(async () => ({
			ok: true,
			orgs: [
				{
					id: organizationId,
					name: "PUBLIC fixture",
					type: "org",
					role: "owner",
				},
			],
		})),
		getNamedSnapshot: vi.fn(async () => ({
			ok: true,
			snapshot: {
				name: recipe.template,
				snapshotId: recipe.snapshotId,
				sourceSandboxId: recipeState.sandboxId,
				status: "ready",
			},
		})),
	} as unknown as BoatApi;
	const fingerprint = (pem: string) =>
		createHash("sha256")
			.update(createPublicKey(pem).export({ type: "spki", format: "der" }))
			.digest("hex");
	const restoreEnvironment = () => {
		for (const [key, value] of previous) {
			if (value === undefined) {
				Reflect.deleteProperty(process.env, key);
			} else {
				process.env[key] = value;
			}
		}
	};
	const merge = (
		key: (typeof envNames)[number],
		values: Record<string, string> | Record<string, ExecutionControllerRecipe>,
	) => {
		const raw = process.env[key];
		return JSON.stringify({
			...(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}),
			...values,
		});
	};
	const cleanupRecipe = async () => {
		await pool.query(
			"DELETE FROM sandbox_recipe_operation WHERE id=$1 AND organization_id=$2 AND project_id=$3",
			[recipeInput.operationId, scope.organizationId, scope.projectId],
		);
	};
	return {
		cleanupRecipe,
		recipe,
		providerApi,
		membershipId,
		userId,
		repositoryId,
		async seed(secrets: Record<string, string>) {
			if (
				!scope.organizationId.startsWith("controller-service-") &&
				!scope.organizationId.startsWith("workspace-")
			) {
				throw Error("PUBLIC owned fixture scope required");
			}
			await db.insert(tables.user).values({
				id: userId,
				email: `${prefix}@example.invalid`,
				name: "PUBLIC synthetic owner",
			});
			await db.insert(tables.userOrganization).values({
				id: membershipId,
				userId,
				organizationId: scope.organizationId,
				role: OrganizationRole.OWNER,
			});
			await db.insert(tables.repository).values({
				id: repositoryId,
				provider: RepositoryProvider.PLOY,
				organizationId: scope.organizationId,
				userId,
				storageRepoId: `${scope.organizationId}/${prefix}`,
				name: prefix,
				fullName: `PUBLIC-SYNTHETIC/${prefix}`,
				url: "https://example.invalid/public-fixture",
				cloneUrl: "https://example.invalid/public-fixture.git",
				defaultBranch: "main",
			});
			await pool.query(
				"UPDATE project SET repository_id=$1,latest_deployment_id=$2 WHERE id=$3 AND organization_id=$4",
				[
					repositoryId,
					issuer.backendDeploymentId,
					scope.projectId,
					scope.organizationId,
				],
			);
			await db.insert(tables.deployment).values({
				id: issuer.backendDeploymentId,
				projectId: scope.projectId,
				commitSha: "0".repeat(40),
				branch: "main",
				sanitizedBranch: "main",
				status: DeploymentStatus.SUCCESS,
				url: issuer.publicMetadata.backendOrigin,
			});
			await db.insert(tables.customDomain).values({
				id: `${prefix}-domain`,
				projectId: scope.projectId,
				domain: new URL(issuer.publicMetadata.backendOrigin).host,
				branch: "main",
				verified: true,
			});
			await db.insert(tables.sandboxRecipeOperation).values({
				id: recipeInput.operationId,
				organizationId: scope.organizationId,
				projectId: scope.projectId,
				idempotencyKey: `${prefix}-approved-recipe`,
				recipeHash: recipeState.recipeHash,
				sourceDigest: recipeInput.sourceDigest,
				recipe: { ...recipeInput },
				state: { ...recipeState },
				phase: "ready",
				expiresAt: new Date(recipeState.acceptedAt + 600000),
			});
			await db.insert(tables.sandboxProjectPolicy).values({
				projectId: scope.projectId,
				organizationId: scope.organizationId,
				provider: "boat",
				sourceKind: "boat-setup",
				image: null,
				templateName: recipe.template,
				templateSnapshotId: recipe.snapshotId,
				revision: 1,
				provenance,
			});
			const facts = await readResourceOwnerDatabaseSnapshot(
				pool,
				scope,
				membershipId,
			);
			if (!facts?.membership) {
				throw Error("PUBLIC actual owned fixture membership missing");
			}
			const sourceKey = issuer.publicMetadata.keys.find(
				(key) =>
					key.role === "backend-response" && key.publicKey === issuer.publicKey,
			);
			const requestKey = issuer.publicMetadata.keys.find(
				(key) =>
					key.role === "platform-request" &&
					key.keyId === issuer.publicMetadata.requestKeyId,
			);
			if (!sourceKey || !requestKey) {
				throw Error("PUBLIC fixture signer missing");
			}
			const grant = resourceOwnerGrantSchema.parse({
				version: 1,
				grantId: `${prefix}-grant`,
				revision: 1,
				status: "active",
				organizationId: scope.organizationId,
				projectId: scope.projectId,
				policyRevision: facts.policy.revision,
				approvedBy: facts.membership,
				backend: {
					issuerId: issuer.id,
					trustedBackendOwnerId: issuer.trustedBackendOwnerId,
					backendPrincipalId: issuer.backendPrincipalId,
					backendDeploymentId: issuer.backendDeploymentId,
					canonicalBackendOrigin: issuer.publicMetadata.backendOrigin,
					signer: {
						issuerId: sourceKey.issuerId,
						keyId: sourceKey.keyId,
						keyRevision: sourceKey.keyRevision,
						publicKeySha256: fingerprint(sourceKey.publicKey),
					},
				},
				native: {
					provider: "boat",
					accountId,
					organizationId,
					templateName: recipe.template,
					templateSnapshotId: recipe.snapshotId,
				},
				resources: {
					databaseBindings: facts.resources.databaseBindings.map(
						({ ownerOrganizationId: _owner, ...binding }) => binding,
					),
					cacheBindings: facts.resources.cacheBindings.map(
						({ ownerOrganizationId: _owner, ...binding }) => binding,
					),
					cronBindings: facts.resources.cronBindings,
				},
			});
			await pool.query(
				"UPDATE sandbox_project_policy SET provenance=$1::jsonb WHERE project_id=$2 AND organization_id=$3",
				[
					JSON.stringify({ ...provenance, executionResourceOwnerGrant: grant }),
					scope.projectId,
					scope.organizationId,
				],
			);
			const current = await readResourceOwnerDatabaseSnapshot(pool, scope);
			Object.assign(
				issuer,
				trustedExecutionIssuerSchema.parse({
					...issuer,
					certifiedResourceOwnerScopeHash: resourceOwnerCertificationHash(
						resourceOwnerProjectionFromFacts(current, grant),
					),
				}),
			);
			assertCurrentResourceOwnerIssuer(issuer, current);
			const { publicKey, ...identity } = requestKey;
			const before = process.env.PLOY_EXECUTION_REQUEST_SIGNER_BINDINGS_JSON;
			const existing = before
				? requestSignerBindingsSchema.parse(JSON.parse(before)).bindings
				: [];
			const registry = requestSignerBindingsSchema.parse({
				version: 1,
				bindings: [
					...existing,
					{
						bindingId: `${prefix}-request-binding`,
						bindingRevision: 1,
						requestPrivateKeyRef: issuer.publicMetadata.requestPrivateKeyRef,
						scope: {
							organizationId: scope.organizationId,
							projectId: scope.projectId,
							trustedBackendOwnerId: issuer.trustedBackendOwnerId,
							backendPrincipalId: issuer.backendPrincipalId,
							backendDeploymentId: issuer.backendDeploymentId,
						},
						key: { ...identity, publicKeySha256: fingerprint(publicKey) },
					},
				],
			});
			process.env.PLOY_EXECUTION_REQUEST_SIGNER_BINDINGS_JSON =
				JSON.stringify(registry);
			process.env.PLOY_EXECUTION_REQUEST_SIGNERS_JSON = merge(
				"PLOY_EXECUTION_REQUEST_SIGNERS_JSON",
				secrets,
			);
			process.env.PLOY_EXECUTION_CONTROLLER_SIGNERS_JSON = merge(
				"PLOY_EXECUTION_CONTROLLER_SIGNERS_JSON",
				secrets,
			);
			process.env.PLOY_EXECUTION_CONTROLLER_RECIPES_JSON = merge(
				"PLOY_EXECUTION_CONTROLLER_RECIPES_JSON",
				{ [issuer.backendDeploymentId]: recipe },
			);
		},
		async cleanup() {
			try {
				await cleanupRecipe();
				await pool.query(
					"DELETE FROM repository WHERE id=$1 AND organization_id=$2 AND user_id=$3",
					[repositoryId, scope.organizationId, userId],
				);
				await pool.query(
					"DELETE FROM user_organization WHERE id=$1 AND organization_id=$2 AND user_id=$3",
					[membershipId, scope.organizationId, userId],
				);
				await pool.query('DELETE FROM "user" WHERE id=$1', [userId]);
			} finally {
				restoreEnvironment();
			}
		},
	};
}
export type ExecutionControllerRecipe = z.infer<
	typeof executionControllerRecipeSchema
>;
