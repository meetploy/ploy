import { db, ProjectStatus } from "@meetploy/db";
import {
	createExecutionRegistrationRoutes,
	trustedExecutionIssuerSchema,
} from "@meetploy/sandbox-core";

import { executionLedgerStore } from "./execution-ledger-store.js";
import {
	originalCleanupRequestSignerForIssuer,
	scopedRequestSignerForIssuer,
} from "./execution-request-signer-issuer.js";

import type {
	ExecutionRegistrationPlan,
	ExecutionRegistrationPlatformSigner,
	TrustedExecutionIssuer,
} from "@meetploy/sandbox-core";

async function findIssuer(
	issuerId: string,
): Promise<TrustedExecutionIssuer | null> {
	const row = await db.query.trustedBackendIssuer.findFirst({
		where: { id: issuerId },
	});
	if (!row) {
		return null;
	}
	const project = await db.query.project.findFirst({
		where: {
			id: row.projectId,
			organizationId: row.organizationId,
			status: { ne: ProjectStatus.DELETED },
		},
		columns: { id: true },
	});
	if (!project) {
		return null;
	}
	const { createdAt: _createdAt, updatedAt: _updatedAt, ...value } = row;
	return trustedExecutionIssuerSchema.parse(value);
}
export async function platformSigner(
	issuer: TrustedExecutionIssuer,
	intent: "growth" | "cleanup" = "growth",
): Promise<ExecutionRegistrationPlatformSigner | null> {
	try {
		if (intent === "growth") {
			return scopedRequestSignerForIssuer(issuer);
		}
		if (intent === "cleanup") {
			return originalCleanupRequestSignerForIssuer(issuer);
		}
		return null;
	} catch {
		return null;
	}
}
async function registrationPlan(
	issuer: TrustedExecutionIssuer,
): Promise<ExecutionRegistrationPlan | null> {
	const policy = await db.query.sandboxProjectPolicy.findFirst({
		where: { projectId: issuer.projectId },
	});
	if (!policy || policy.disabledAt) {
		return null;
	}
	// NEW explicit platform metadata pin; existing policy/config has no implied pin or Root availability.
	const raw: unknown = policy.provenance?.executionRegistration;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return null;
	}
	const plan = raw as Record<string, unknown>;
	if (
		Object.keys(plan).some(
			(key) => !["provider", "image", "platformControllerSha256"].includes(key),
		) ||
		plan.provider !== policy.provider ||
		typeof plan.image !== "string" ||
		!plan.image ||
		plan.image.length > 512 ||
		typeof plan.platformControllerSha256 !== "string" ||
		!/^[a-f0-9]{64}$/.test(plan.platformControllerSha256)
	) {
		return null;
	}
	return {
		provider: policy.provider,
		image: plan.image,
		platformControllerSha256: plan.platformControllerSha256,
	};
}
export function createPlatformExecutionRegistrationRoutes() {
	return createExecutionRegistrationRoutes({
		store: executionLedgerStore,
		findIssuer,
		loadPlatformSigner: platformSigner,
		loadRegistrationPlan: registrationPlan,
	});
}
