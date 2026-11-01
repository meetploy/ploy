import { createPublicKey } from "node:crypto";

import { db, ProjectStatus } from "@meetploy/db";
import {
	createExecutionRegistrationRoutes,
	parseExecutionJson,
	trustedExecutionIssuerSchema,
} from "@meetploy/sandbox-core";

import { executionLedgerStore } from "./execution-ledger-store.js";

import type {
	TrustedExecutionIssuer,
	ExecutionRegistrationPlatformSigner,
	ExecutionRegistrationPlan,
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
): Promise<ExecutionRegistrationPlatformSigner | null> {
	// Server-only private material; no request, VM, settings or SQLite fallback and no auto-enrollment.
	const raw = process.env.PLOY_EXECUTION_REQUEST_SIGNERS_JSON;
	if (!raw) {
		return null;
	}
	const value = parseExecutionJson(raw);
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const privateKey = (value as Record<string, unknown>)[
		issuer.publicMetadata.requestPrivateKeyRef
	];
	if (typeof privateKey !== "string" || privateKey.length > 4096) {
		return null;
	}
	const keys = issuer.publicMetadata.keys.filter(
		(key) =>
			key.status === "active" &&
			key.role === "platform-request" &&
			key.keyId === issuer.publicMetadata.requestKeyId,
	);
	if (keys.length !== 1) {
		return null;
	}
	try {
		if (
			createPublicKey(privateKey)
				.export({ type: "spki", format: "pem" })
				.toString() !== keys[0].publicKey
		) {
			return null;
		}
	} catch {
		return null;
	}
	const key = keys[0];
	return {
		issuerId: key.issuerId,
		keyId: key.keyId,
		keyRevision: key.keyRevision,
		registryRevision: key.registryRevision,
		privateKey,
	};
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
