import { z } from "zod";

import { pool, db } from "@meetploy/db";
import { readResourceOwnerDatabaseSnapshot } from "@meetploy/db/resource-owner-scope";
import {
	executionCanonicalHash,
	executionControllerRecipeSchema,
	parseExecutionJson,
} from "@meetploy/sandbox-core";
import {
	makeResourceOwnerCertification,
	resourceOwnerGrantSchema,
	resourceOwnerProjectionFromFacts,
	assertManagedResourceOwnerTemplate,
	resourceOwnerPinMetadataSchema,
} from "@meetploy/sandbox-core/resource-owner";

import { boatRecipeProvenance } from "./boat-recipe.js";
import { createBoatApi } from "./boat-runtime.js";
import { EXECUTION_CONTROLLER_HELPER_SHA256 } from "./execution-controller-install.js";

import type { BoatRecipeState, BoatSetupRecipe } from "./boat-recipe.js";
import type { ResourceOwnerCertification } from "@meetploy/sandbox-core/resource-owner";

const selector = z
	.object({
		organizationId: z.string().min(1).max(256),
		projectId: z.string().min(1).max(256),
	})
	.strict();
function denied(): never {
	throw Error("RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE");
}
/** Privileged, unmounted reader. Fixed platform DB/SDK only; selectors are never evidence. */
export async function readResourceOwnerCertification(
	raw: unknown,
): Promise<ResourceOwnerCertification> {
	const originalGlobal = process.env.BOAT_ORG;
	const started = performance.now(),
		wall = Date.now(),
		signal = AbortSignal.timeout(5000);
	const check = () => {
		const now = performance.now();
		if (
			signal.aborted ||
			process.env.BOAT_ORG !== originalGlobal ||
			!Number.isFinite(now) ||
			now < started ||
			now - started >= 5000 ||
			Date.now() < wall
		) {
			denied();
		}
	};
	let onAbort = () => {};
	const timeout = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(Error("RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE"));
		signal.addEventListener("abort", onAbort, { once: true });
	});
	const work = (async () => {
		try {
			check();
			const scope = selector.parse(raw);
			const first = await readResourceOwnerDatabaseSnapshot(pool, scope);
			check();
			if (!first) {
				return denied();
			}
			assertManagedResourceOwnerTemplate(first.policy);
			const grant = resourceOwnerGrantSchema.parse(
				first.policy.provenance?.executionResourceOwnerGrant,
			);
			const projection = resourceOwnerProjectionFromFacts(first, grant);
			const namespace = await readApprovedNativeNamespace(
				scope,
				first.policy,
				originalGlobal,
				check,
			);
			const native = await observeNativeSelection(
				{
					templateName: grant.native.templateName,
					templateSnapshotId: grant.native.templateSnapshotId,
				},
				signal,
				namespace,
				check,
			);
			check();
			if (
				native.accountId !== grant.native.accountId ||
				native.organizationId !== grant.native.organizationId
			) {
				return denied();
			}
			const current = await readResourceOwnerDatabaseSnapshot(pool, scope);
			check();
			if (
				!current ||
				executionCanonicalHash("resource-owner-db-snapshot", current) !==
					executionCanonicalHash("resource-owner-db-snapshot", first)
			) {
				return denied();
			}
			resourceOwnerProjectionFromFacts(current, grant);
			await assertNativeNamespaceCurrent(
				scope,
				current.policy,
				originalGlobal,
				namespace,
				check,
			);
			const certificate = makeResourceOwnerCertification(
				projection,
				Date.now(),
			);
			check();
			return certificate;
		} catch {
			return denied();
		}
	})();
	try {
		return await Promise.race([work, timeout]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}
async function observeNativeSelection(
	policy: { templateName: string; templateSnapshotId: string },
	signal: AbortSignal,
	namespace: NativeNamespace,
	check: () => void,
) {
	check();
	const { configured } = namespace;
	const api = createBoatApi();
	const me = await api.me({ signal });
	check();
	if (
		!me.ok ||
		!me.user ||
		me.user.accountStatus !== "active" ||
		me.user.suspended !== false ||
		me.user.closed !== false
	) {
		return denied();
	}
	const accountId = me.user.id;
	const organizations = await api.listOrganizations({ signal });
	check();
	if (!organizations.ok || !Array.isArray(organizations.orgs)) {
		return denied();
	}
	const selected = organizations.orgs.filter((org) => {
		if (namespace.operationPin === undefined) {
			return org.id === configured || org.name === configured;
		}
		if (configured === "personal") {
			return org.type === "personal" && org.id === accountId;
		}
		return (
			org.id === configured &&
			(org.type === "org" || (org.type === "personal" && org.id === accountId))
		);
	});
	if (selected.length !== 1 || selected[0].role !== "owner") {
		return denied();
	}
	const snapshot = await api.getNamedSnapshot(
		{ name: policy.templateName },
		{ signal },
	);
	check();
	if (
		!snapshot.ok ||
		snapshot.snapshot.name !== policy.templateName ||
		snapshot.snapshot.status !== "ready" ||
		snapshot.snapshot.snapshotId !== policy.templateSnapshotId ||
		(namespace.operationPin !== undefined &&
			snapshot.snapshot.sourceSandboxId !== namespace.sourceSandboxId)
	) {
		return denied();
	}
	return { accountId, organizationId: selected[0].id };
}
/** Authenticated admin discovery only; this is not a certificate or an execution grant. */
export async function readNativeResourceOwnerSelection(raw: unknown) {
	const originalGlobal = process.env.BOAT_ORG;
	const started = performance.now(),
		wall = Date.now(),
		signal = AbortSignal.timeout(5000);
	const check = () => {
		const now = performance.now();
		if (
			signal.aborted ||
			process.env.BOAT_ORG !== originalGlobal ||
			!Number.isFinite(now) ||
			now < started ||
			now - started >= 5000 ||
			Date.now() < wall
		) {
			return denied();
		}
	};
	let onAbort = () => {};
	const timeout = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(Error("RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE"));
		signal.addEventListener("abort", onAbort, { once: true });
	});
	const work = (async () => {
		try {
			check();
			const scope = selector.parse(raw);
			const first = await readResourceOwnerDatabaseSnapshot(pool, scope);
			check();
			if (
				!first ||
				first.organizationStatus !== "active" ||
				first.projectStatus !== "active" ||
				first.policy.disabled ||
				first.policy.provider !== "boat" ||
				first.policy.sourceKind !== "boat-setup" ||
				!first.policy.templateName ||
				!first.policy.templateSnapshotId
			) {
				return denied();
			}
			assertManagedResourceOwnerTemplate(first.policy);
			const namespace = await readApprovedNativeNamespace(
				scope,
				first.policy,
				originalGlobal,
				check,
			);
			const native = await observeNativeSelection(
				{
					templateName: first.policy.templateName,
					templateSnapshotId: first.policy.templateSnapshotId,
				},
				signal,
				namespace,
				check,
			);
			const current = await readResourceOwnerDatabaseSnapshot(pool, scope);
			check();
			if (
				!current ||
				executionCanonicalHash("resource-owner-db-snapshot", current) !==
					executionCanonicalHash("resource-owner-db-snapshot", first)
			) {
				return denied();
			}
			await assertNativeNamespaceCurrent(
				scope,
				current.policy,
				originalGlobal,
				namespace,
				check,
			);
			check();
			return {
				observedAt: Date.now(),
				native,
				templateName: first.policy.templateName,
				templateSnapshotId: first.policy.templateSnapshotId,
			};
		} catch {
			return denied();
		}
	})();
	try {
		return await Promise.race([work, timeout]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}
export async function readResourceOwnerPinMetadata(raw: unknown) {
	try {
		const certificate = await readResourceOwnerCertification(raw);
		const configured = process.env.PLOY_EXECUTION_CONTROLLER_RECIPES_JSON;
		if (!configured || Buffer.byteLength(configured) > 65536) {
			return denied();
		}
		const records = parseExecutionJson(configured);
		if (!records || typeof records !== "object" || Array.isArray(records)) {
			return denied();
		}
		const recipe = executionControllerRecipeSchema.parse(
			(records as Record<string, unknown>)[
				certificate.scope.backendDeploymentId
			],
		);
		if (
			recipe.platformControllerSha256 !== EXECUTION_CONTROLLER_HELPER_SHA256
		) {
			return denied();
		}
		const native = certificate.projection.native;
		return resourceOwnerPinMetadataSchema.parse({
			observedAt: certificate.observedAt,
			organizationId: certificate.scope.organizationId,
			projectId: certificate.scope.projectId,
			backendDeploymentId: certificate.scope.backendDeploymentId,
			provider: "boat",
			sourceKind: "boat-setup",
			accountId: native.accountId,
			nativeOrganizationId: native.organizationId,
			templateName: native.templateName,
			templateSnapshotId: native.templateSnapshotId,
			platformControllerSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
			grantId: certificate.grantId,
			grantRevision: certificate.grantRevision,
			policyRevision: certificate.policyRevision,
			recipe,
		});
	} catch {
		return denied();
	}
}
type OwnerScope = z.infer<typeof selector>;
type OwnerPolicy = NonNullable<
	Awaited<ReturnType<typeof readResourceOwnerDatabaseSnapshot>>
>["policy"];
interface NativeNamespace {
	configured: string;
	operationPin?: string;
	sourceSandboxId?: string;
}
async function readApprovedNativeNamespace(
	scope: OwnerScope,
	policy: OwnerPolicy,
	originalGlobal: string | undefined,
	check: () => void,
): Promise<NativeNamespace> {
	check();
	if (originalGlobal !== undefined) {
		const configured = originalGlobal.trim();
		if (!configured) {
			return denied();
		}
		return { configured };
	}
	const recorded = policy.provenance;
	if (
		!recorded ||
		typeof recorded.operationId !== "string" ||
		!recorded.operationId
	) {
		return denied();
	}
	const row = await db.query.sandboxRecipeOperation.findFirst({
		where: {
			id: recorded.operationId,
			organizationId: scope.organizationId,
			projectId: scope.projectId,
			phase: "ready",
		},
	});
	check();
	if (
		!row ||
		row.id !== recorded.operationId ||
		row.organizationId !== scope.organizationId ||
		row.projectId !== scope.projectId ||
		row.phase !== "ready"
	) {
		return denied();
	}
	const recipe = row.recipe as unknown as BoatSetupRecipe;
	const state = row.state as unknown as BoatRecipeState;
	const provenance = boatRecipeProvenance(recipe, state);
	if (
		typeof provenance.sourceSandboxId !== "string" ||
		!provenance.sourceSandboxId ||
		provenance.sourceSandboxId !== provenance.sourceSandboxId.trim() ||
		provenance.sourceSandboxId.length > 256
	) {
		return denied();
	}
	if (
		provenance.organizationId !== scope.organizationId ||
		provenance.projectId !== scope.projectId ||
		provenance.operationId !== row.id ||
		provenance.recipeHash !== row.recipeHash ||
		provenance.sourceDigest !== row.sourceDigest ||
		provenance.templateName !== policy.templateName ||
		provenance.templateSnapshotId !== policy.templateSnapshotId ||
		Object.keys(provenance).some((key) => !Object.hasOwn(recorded, key))
	) {
		return denied();
	}
	const policyProvenance = Object.fromEntries(
		Object.keys(provenance).map((key) => [key, recorded[key]]),
	);
	if (
		executionCanonicalHash("resource-owner-approved-provenance", provenance) !==
		executionCanonicalHash(
			"resource-owner-approved-provenance",
			policyProvenance,
		)
	) {
		return denied();
	}
	check();
	return {
		configured: recipe.boatOrg,
		sourceSandboxId: provenance.sourceSandboxId,
		operationPin: executionCanonicalHash("resource-owner-approved-operation", {
			id: row.id,
			organizationId: row.organizationId,
			projectId: row.projectId,
			phase: row.phase,
			recipeHash: row.recipeHash,
			sourceDigest: row.sourceDigest,
			recipe: row.recipe,
			state: row.state,
		}),
	};
}
async function assertNativeNamespaceCurrent(
	scope: OwnerScope,
	policy: OwnerPolicy,
	originalGlobal: string | undefined,
	namespace: NativeNamespace,
	check: () => void,
): Promise<void> {
	check();
	if (namespace.operationPin === undefined) {
		return;
	}
	const current = await readApprovedNativeNamespace(
		scope,
		policy,
		originalGlobal,
		check,
	);
	if (
		current.operationPin !== namespace.operationPin ||
		current.configured !== namespace.configured ||
		current.sourceSandboxId !== namespace.sourceSandboxId
	) {
		return denied();
	}
	check();
}
