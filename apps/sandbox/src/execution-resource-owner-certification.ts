import { z } from "zod";

import { pool } from "@meetploy/db";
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

import { createBoatApi } from "./boat-runtime.js";
import { EXECUTION_CONTROLLER_HELPER_SHA256 } from "./execution-controller-install.js";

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
	const started = performance.now(),
		wall = Date.now(),
		signal = AbortSignal.timeout(5000);
	const check = () => {
		const now = performance.now();
		if (
			signal.aborted ||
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
			const native = await observeNativeSelection(
				{
					templateName: grant.native.templateName,
					templateSnapshotId: grant.native.templateSnapshotId,
				},
				signal,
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
			return makeResourceOwnerCertification(projection, Date.now());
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
) {
	const configured = process.env.BOAT_ORG?.trim();
	if (!configured) {
		return denied();
	}
	const api = createBoatApi();
	const me = await api.me({ signal });
	signal.throwIfAborted();
	if (
		!me.ok ||
		!me.user ||
		me.user.accountStatus !== "active" ||
		me.user.suspended !== false ||
		me.user.closed !== false
	) {
		return denied();
	}
	const organizations = await api.listOrganizations({ signal });
	signal.throwIfAborted();
	if (!organizations.ok || !Array.isArray(organizations.orgs)) {
		return denied();
	}
	const selected = organizations.orgs.filter(
		(org) => org.id === configured || org.name === configured,
	);
	if (selected.length !== 1 || selected[0].role !== "owner") {
		return denied();
	}
	const snapshot = await api.getNamedSnapshot(
		{ name: policy.templateName },
		{ signal },
	);
	signal.throwIfAborted();
	if (
		!snapshot.ok ||
		snapshot.snapshot.name !== policy.templateName ||
		snapshot.snapshot.status !== "ready" ||
		snapshot.snapshot.snapshotId !== policy.templateSnapshotId ||
		process.env.BOAT_ORG?.trim() !== configured
	) {
		return denied();
	}
	return { accountId: me.user.id, organizationId: selected[0].id };
}
/** Authenticated admin discovery only; this is not a certificate or an execution grant. */
export async function readNativeResourceOwnerSelection(raw: unknown) {
	const signal = AbortSignal.timeout(5000);
	let onAbort = () => {};
	const timeout = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(Error("RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE"));
		signal.addEventListener("abort", onAbort, { once: true });
	});
	const work = (async () => {
		try {
			const scope = selector.parse(raw),
				first = await readResourceOwnerDatabaseSnapshot(pool, scope);
			signal.throwIfAborted();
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
			const native = await observeNativeSelection(
				{
					templateName: first.policy.templateName,
					templateSnapshotId: first.policy.templateSnapshotId,
				},
				signal,
			);
			const current = await readResourceOwnerDatabaseSnapshot(pool, scope);
			signal.throwIfAborted();
			if (
				!current ||
				executionCanonicalHash("resource-owner-db-snapshot", current) !==
					executionCanonicalHash("resource-owner-db-snapshot", first)
			) {
				return denied();
			}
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
