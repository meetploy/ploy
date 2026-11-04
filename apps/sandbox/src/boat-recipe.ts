import { createHash } from "node:crypto";

import { ResponseError } from "@boatdev/sdk";

import { shellQuote } from "@meetploy/sandbox-core";

import { isBoatFileWriteAck } from "./boat-file-write-ack.js";
import { observeGuestSetupDiagnostic } from "./boat-setup-diagnostic.js";

import type { BoatApi } from "@boatdev/sdk";
import type {
	GuestReportedSetupDiagnostic,
	BoatRecipeMaintenanceIntent,
} from "@meetploy/shared";

export const BOAT_RECIPE_EXECUTION_LIMITS = {
	machineType: "small",
	ttlSeconds: 600,
} as const;

export const BOAT_RECIPE_ARTIFACT_DIR = "/home/user/.ploy-recipe-artifacts";
export const BOAT_RECIPE_MAX_MS = 10 * 60_000;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;

export interface BoatRecipeArtifact {
	name: string;
	contentBase64: string;
	sha256: string;
}

export interface BoatSetupRecipe {
	sourceKind: "boat-setup";
	organizationId: string;
	projectId: string;
	operationId: string;
	setupScript: string;
	sourceDigest: string;
	runtimeBundleDigest: string;
	cliVersions: Record<string, string>;
	artifacts: BoatRecipeArtifact[];
	boatOrg: string;
}

export interface BoatRecipeState {
	phase: "pending" | "setup" | "snapshot" | "ready";
	recipeHash: string;
	templateName: string;
	acceptedAt: number;
	readonly operationId?: string;
	sandboxId?: string;
	snapshotId?: string;
	artifactsUploaded?: boolean;
	/** Safe staging is distinct from the legacy upload-and-release flag above. */
	artifactsStaged?: boolean;
	setupGateReleased?: boolean;
	maintenance?: BoatRecipeMaintenanceIntent;
	cleanupOperationId?: string;
	machineDeleted?: boolean;
	readonly primaryFailure?: BoatRecipePrimaryFailure;
	cleanupErrorCode?:
		| "boat_provider_retryable"
		| "boat_recipe_cleanup_requires_reconciled_sandbox"
		| null;
}

export class BoatRecipeError extends Error {
	public constructor(
		public readonly code: string,
		public readonly primaryFailure?: BoatRecipePrimaryFailure,
	) {
		super(code);
	}
}

export function sha256(value: string | Buffer): string {
	return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/** Inputs come from a confirmed, scoped platform operation, never a worker binding. */
export function planBoatSetupRecipe(
	recipe: BoatSetupRecipe,
	acceptedAt = Date.now(),
): BoatRecipeState {
	if (recipe.sourceKind !== "boat-setup") {
		throw new BoatRecipeError("boat_oci_import_unsupported");
	}
	if (
		![
			recipe.organizationId,
			recipe.projectId,
			recipe.operationId,
			recipe.boatOrg,
		].every((id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id))
	) {
		throw new BoatRecipeError("boat_recipe_invalid_scope");
	}
	if (
		typeof recipe.setupScript !== "string" ||
		!recipe.setupScript.trim() ||
		Buffer.byteLength(recipe.setupScript) > 32768 ||
		sha256(recipe.setupScript) !== recipe.sourceDigest
	) {
		throw new BoatRecipeError("boat_recipe_source_digest_mismatch");
	}
	if (
		!/^sha256:[a-f0-9]{64}$/.test(recipe.runtimeBundleDigest) ||
		!recipe.cliVersions ||
		Object.entries(recipe.cliVersions).some(
			([name, version]) =>
				!/^[A-Za-z0-9_.@/-]{1,128}$/.test(name) ||
				!/^[A-Za-z0-9_.+-]{1,128}$/.test(version),
		)
	) {
		throw new BoatRecipeError("boat_recipe_invalid_software_manifest");
	}
	if (
		!Array.isArray(recipe.artifacts) ||
		recipe.artifacts.length > 4 ||
		new Set(recipe.artifacts.map((artifact) => artifact.name)).size !==
			recipe.artifacts.length
	) {
		throw new BoatRecipeError("boat_recipe_invalid_artifacts");
	}
	let total = 0;
	for (const artifact of recipe.artifacts) {
		if (
			!/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(artifact.name) ||
			artifact.name === ".ready" ||
			!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
				artifact.contentBase64,
			)
		) {
			throw new BoatRecipeError("boat_recipe_invalid_artifacts");
		}
		const bytes = Buffer.from(artifact.contentBase64, "base64");
		total += bytes.length;
		if (
			bytes.length > MAX_ARTIFACT_BYTES ||
			sha256(bytes) !== artifact.sha256
		) {
			throw new BoatRecipeError("boat_recipe_artifact_digest_mismatch");
		}
	}
	if (
		total > 4 * 1024 * 1024 ||
		!recipe.artifacts.some(
			(artifact) => artifact.sha256 === recipe.runtimeBundleDigest,
		)
	) {
		throw new BoatRecipeError("boat_recipe_runtime_bundle_required");
	}
	if (Buffer.byteLength(setupWrapper(recipe)) > 65536) {
		throw new BoatRecipeError("boat_recipe_wrapped_setup_too_large");
	}
	const recipeHash = sha256(
		JSON.stringify({
			sourceKind: recipe.sourceKind,
			organizationId: recipe.organizationId,
			projectId: recipe.projectId,
			operationId: recipe.operationId,
			sourceDigest: recipe.sourceDigest,
			runtimeBundleDigest: recipe.runtimeBundleDigest,
			cliVersions: Object.entries(recipe.cliVersions).sort(([a], [b]) =>
				a.localeCompare(b),
			),
			artifacts: recipe.artifacts.map(({ name, sha256: digest }) => ({
				name,
				sha256: digest,
			})),
			boatOrg: recipe.boatOrg,
		}),
	);
	return {
		phase: "pending",
		operationId: recipe.operationId,
		recipeHash,
		templateName: `ploy-project-${recipeHash.slice(7, 55)}`,
		acceptedAt,
	};
}

function setupWrapper(recipe: BoatSetupRecipe): string {
	const directory = shellQuote(BOAT_RECIPE_ARTIFACT_DIR);
	const checks = recipe.artifacts
		.map(
			(artifact) =>
				`printf '%s  %s\n' ${shellQuote(artifact.sha256.slice(7))} ${shellQuote(`${BOAT_RECIPE_ARTIFACT_DIR}/${artifact.name}`)} | sha256sum --check --status`,
		)
		.join("\n");
	return `set -euo pipefail\nexport PLOY_RECIPE_ARTIFACT_DIR=${directory}\nmkdir -p ${directory}\nchmod 700 ${directory}\nfor i in $(seq 1 540); do [ ! -f ${directory}/.ready ] || break; sleep 1; done\ntest -f ${directory}/.ready\n${checks}\nprintf %s ${shellQuote(recipe.setupScript)} > ${directory}/.approved-setup.sh\nchmod 700 ${directory}/.approved-setup.sh\nbash -euo pipefail ${directory}/.approved-setup.sh\nrm -rf -- ${directory}\n`;
}

/** One bounded durable-saga step. The caller persists state and owns the DB lease. */
export async function advanceBoatRecipe(
	api: BoatApi,
	recipe: BoatSetupRecipe,
	state: BoatRecipeState,
	now = Date.now(),
): Promise<BoatRecipeState> {
	if (state.maintenance && state.maintenance.status !== "complete") {
		throw new BoatRecipeError("boat_recipe_maintenance_uncertain");
	}
	const expected = planBoatSetupRecipe(recipe, state.acceptedAt);
	if (
		state.recipeHash !== expected.recipeHash ||
		state.templateName !== expected.templateName ||
		!Number.isFinite(state.acceptedAt) ||
		state.acceptedAt > now
	) {
		throw new BoatRecipeError("boat_recipe_state_mismatch");
	}
	if (state.phase === "ready") {
		return state;
	}
	if (now >= state.acceptedAt + BOAT_RECIPE_MAX_MS) {
		throw new BoatRecipeError("boat_recipe_deadline_exceeded");
	}
	const options = { signal: AbortSignal.timeout(20_000) };
	if (state.phase === "pending") {
		const { sandbox } = await api.create(
			{
				idempotencyKey: `ploy-recipe-${recipe.operationId}`,
				org: recipe.boatOrg,
				createSandboxRequest: {
					noEnv: true,
					snapshots: true,
					type: BOAT_RECIPE_EXECUTION_LIMITS.machineType,
					ttlSeconds: BOAT_RECIPE_EXECUTION_LIMITS.ttlSeconds,
					setupScript: setupWrapper(recipe),
				},
			},
			options,
		);
		return { ...state, phase: "setup", sandboxId: sandbox.id };
	}
	if (!state.sandboxId || !/^bx_[A-Za-z0-9_-]+$/.test(state.sandboxId)) {
		throw new BoatRecipeError("boat_recipe_invalid_sandbox");
	}
	if (state.phase === "setup") {
		const { sandbox } = await api.get({ sandboxId: state.sandboxId }, options);
		if (
			["error", "cancelled", "archived", "archiving"].includes(sandbox.state)
		) {
			throw new BoatRecipeError("boat_recipe_machine_unavailable");
		}
		if (!["ready", "running", "idle"].includes(sandbox.state)) {
			return state;
		}
		if (sandbox.holdsCreatorLogins !== false) {
			throw new BoatRecipeError("boat_recipe_account_credentials_present");
		}
		if (sandbox.setupStatus === "failed") {
			throw new BoatRecipeError("boat_recipe_setup_failed", {
				version: 1,
				code: "boat_recipe_setup_failed",
				operationId: recipe.operationId,
				sourceDigest: recipe.sourceDigest,
				phase: "setup",
				observedAt: new Date(now).toISOString(),
				providerState:
					sandbox.state === "ready"
						? "ready"
						: sandbox.state === "running"
							? "running"
							: "idle",
				setupStatus: "failed",
				exitCode: null,
				guestReported: observeGuestSetupDiagnostic(recipe, state, sandbox),
			});
		}
		if (sandbox.setupStatus !== "done") {
			if (state.artifactsUploaded) {
				return state;
			}
			for (const artifact of recipe.artifacts) {
				const acknowledgement = await api.writeFile(
					{
						sandboxId: state.sandboxId,
						fileWriteRequest: {
							path: `${BOAT_RECIPE_ARTIFACT_DIR}/${artifact.name}`,
							content: artifact.contentBase64,
							encoding: "base64",
						},
					},
					options,
				);
				assertBoatRecipeWriteAck(
					acknowledgement,
					`${BOAT_RECIPE_ARTIFACT_DIR}/${artifact.name}`,
					"base64",
					artifact.contentBase64,
				);
			}
			const readyAcknowledgement = await api.writeFile(
				{
					sandboxId: state.sandboxId,
					fileWriteRequest: {
						path: `${BOAT_RECIPE_ARTIFACT_DIR}/.ready`,
						content: "ready",
						encoding: "utf8",
					},
				},
				options,
			);
			assertBoatRecipeWriteAck(
				readyAcknowledgement,
				`${BOAT_RECIPE_ARTIFACT_DIR}/.ready`,
				"utf8",
				"ready",
			);
			return { ...state, artifactsUploaded: true };
		}
		const existing = await readSnapshot(api, state.templateName, options);
		if (existing) {
			if (existing.sourceSandboxId !== state.sandboxId) {
				throw new BoatRecipeError("boat_recipe_snapshot_name_conflict");
			}
		} else {
			await api.saveNamedSnapshot(
				{
					namedSnapshotSaveRequest: {
						sandboxId: state.sandboxId,
						name: state.templateName,
					},
				},
				options,
			);
		}
		return { ...state, phase: "snapshot" };
	}
	if (state.phase !== "snapshot") {
		throw new BoatRecipeError("boat_recipe_invalid_phase");
	}
	const snapshot = await readSnapshot(api, state.templateName, options);
	if (!snapshot || snapshot.sourceSandboxId !== state.sandboxId) {
		throw new BoatRecipeError("boat_recipe_snapshot_source_mismatch");
	}
	if (snapshot.status === "failed") {
		throw new BoatRecipeError("boat_recipe_snapshot_failed");
	}
	if (snapshot.status !== "ready" || !snapshot.snapshotId) {
		return state;
	}
	return { ...state, phase: "ready", snapshotId: snapshot.snapshotId };
}

async function readSnapshot(api: BoatApi, name: string, options: RequestInit) {
	try {
		return (await api.getNamedSnapshot({ name }, options)).snapshot;
	} catch (error) {
		if (error instanceof ResponseError && error.response.status === 404) {
			return null;
		}
		throw error;
	}
}

export function boatRecipeProvenance(
	recipe: BoatSetupRecipe,
	state: BoatRecipeState,
) {
	const expected = planBoatSetupRecipe(recipe, state.acceptedAt);
	if (
		state.phase !== "ready" ||
		!state.snapshotId ||
		!state.sandboxId ||
		expected.recipeHash !== state.recipeHash ||
		expected.templateName !== state.templateName
	) {
		throw new BoatRecipeError("boat_recipe_not_ready");
	}
	return {
		provider: "boat" as const,
		sourceKind: "boat-setup" as const,
		organizationId: recipe.organizationId,
		projectId: recipe.projectId,
		operationId: recipe.operationId,
		sourceDigest: recipe.sourceDigest,
		recipeHash: state.recipeHash,
		templateName: state.templateName,
		templateSnapshotId: state.snapshotId,
		sourceSandboxId: state.sandboxId,
		approvedRuntimeBundleDigest: recipe.runtimeBundleDigest,
		approvedCliVersions: recipe.cliVersions,
		executionLimits: { ...BOAT_RECIPE_EXECUTION_LIMITS },
		verifiedIsolation: false as const,
	};
}

/** Explicit cleanup deletes only this operation's builder; the independent named snapshot is retained. */
export async function cleanupBoatRecipe(
	api: BoatApi,
	recipe: BoatSetupRecipe,
	state: BoatRecipeState,
): Promise<BoatRecipeState> {
	const expected = planBoatSetupRecipe(recipe, state.acceptedAt);
	if (
		state.recipeHash !== expected.recipeHash ||
		state.templateName !== expected.templateName ||
		!state.sandboxId ||
		!/^bx_[A-Za-z0-9_-]+$/.test(state.sandboxId)
	) {
		throw new BoatRecipeError(
			"boat_recipe_cleanup_requires_reconciled_sandbox",
		);
	}
	if (state.machineDeleted) {
		return state;
	}
	const options = { signal: AbortSignal.timeout(20_000) };
	if (state.cleanupOperationId) {
		const { operation } = await api.getDeletionOperation(
			{ operationId: state.cleanupOperationId },
			options,
		);
		return operation.status === "completed"
			? { ...state, machineDeleted: true }
			: state;
	}
	try {
		const { operation } = await api.deleteSandbox(
			{ sandboxId: state.sandboxId, xAsciiConfirmDelete: state.sandboxId },
			options,
		);
		return {
			...state,
			cleanupOperationId: operation.id,
			machineDeleted: operation.status === "completed",
		};
	} catch (error) {
		if (error instanceof ResponseError && error.response.status === 404) {
			return { ...state, machineDeleted: true };
		}
		throw error;
	}
}
export interface BoatRecipePrimaryFailure {
	version: 1;
	code: "boat_recipe_setup_failed";
	operationId: string;
	sourceDigest: string;
	phase: "setup";
	observedAt: string;
	providerState: "ready" | "running" | "idle";
	setupStatus: "failed";
	/** The current SDK exposes only unstructured stderr, not a typed numeric exit. */
	exitCode: null;
	guestReported?: GuestReportedSetupDiagnostic | null;
}
export function assertBoatRecipeWriteAck(
	value: unknown,
	path: string,
	encoding: "base64" | "utf8",
	content: string,
): void {
	if (!isBoatFileWriteAck(value, path, encoding, content)) {
		throw new BoatRecipeError("boat_recipe_file_write_unacknowledged");
	}
}
