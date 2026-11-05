import { randomUUID } from "node:crypto";

import { pool, ProjectStatus, OrganizationStatus } from "@meetploy/db";

import { maintainBoatRecipe } from "./boat-recipe-maintenance.js";
import {
	BOAT_RECIPE_MAX_MS,
	BoatRecipeError,
	planBoatSetupRecipe,
} from "./boat-recipe.js";

import type { BoatRecipeState, BoatSetupRecipe } from "./boat-recipe.js";
import type { BoatApi } from "@boatdev/sdk";
import type { tables } from "@meetploy/db";
import type {
	BoatRecipeMaintenanceAction,
	BoatRecipeMaintenanceRequest,
	BoatRecipeMaintenanceView,
} from "@meetploy/shared";

type Operation = typeof tables.sandboxRecipeOperation.$inferSelect;
export type MaintenanceOperation = Operation & {
	casToken: string;
	exactExpiresAt: string;
};
export interface MaintenanceScope {
	organizationId: string;
	projectId: string;
	operationId: string;
}
const projection = `o.id, o.organization_id AS "organizationId", o.project_id AS "projectId", o.idempotency_key AS "idempotencyKey", o.recipe_hash AS "recipeHash", o.source_digest AS "sourceDigest", o.recipe, o.state, o.phase, o.error_code AS "errorCode", o.lease_owner AS "leaseOwner", o.lease_until AT TIME ZONE 'UTC' AS "leaseUntil", o.expires_at AS "expiresAt", o.created_at AS "createdAt", o.updated_at AS "updatedAt", 'v1:'||o.xmin::text AS "casToken", to_char(o.expires_at,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "exactExpiresAt"`;
function failure(code = "boat_recipe_maintenance_conflict"): never {
	throw new BoatRecipeError(code);
}

/** Raw operation xmin/expiry is authoritative. JS Date is NEVER used for the CAS token. */
export async function readRecipeMaintenance(
	scope: MaintenanceScope,
): Promise<MaintenanceOperation> {
	const result = await pool.query<MaintenanceOperation>(
		`SELECT ${projection} FROM sandbox_recipe_operation o JOIN project p ON p.id=o.project_id AND p.organization_id=o.organization_id JOIN organization g ON g.id=o.organization_id WHERE o.id=$1 AND o.organization_id=$2 AND o.project_id=$3 AND p.status=$4 AND g.status=$5`,
		[
			scope.operationId,
			scope.organizationId,
			scope.projectId,
			ProjectStatus.ACTIVE,
			OrganizationStatus.ACTIVE,
		],
	);
	if (result.rows.length !== 1) {
		failure("boat_recipe_maintenance_not_found");
	}
	return result.rows[0];
}
export function recipeMaintenanceView(
	row: MaintenanceOperation,
	action: BoatRecipeMaintenanceAction | "view" = "view",
	observation: BoatRecipeMaintenanceView["observation"] = null,
	status?: BoatRecipeMaintenanceView["status"],
): BoatRecipeMaintenanceView {
	const state = row.state as unknown as BoatRecipeState;
	return {
		version: 1,
		action,
		operationId: row.id,
		recipeHash: row.recipeHash,
		sourceDigest: row.sourceDigest,
		sandboxId: state.sandboxId ?? "",
		expiresAt: row.exactExpiresAt,
		casToken: row.casToken,
		artifactsStaged: state.artifactsStaged === true,
		setupGateReleased:
			state.setupGateReleased === true || state.artifactsUploaded === true,
		intent: state.maintenance
			? {
					version: 1,
					id: state.maintenance.id,
					action: state.maintenance.action,
					status: state.maintenance.status,
					acknowledgedArtifacts: [...state.maintenance.acknowledgedArtifacts],
					gateReleased: state.maintenance.gateReleased,
				}
			: null,
		observation,
		status:
			status ??
			(state.maintenance && state.maintenance.status !== "complete"
				? "unknown"
				: "ready"),
	};
}
function assertPins(
	row: MaintenanceOperation,
	scope: MaintenanceScope,
	input: BoatRecipeMaintenanceRequest,
) {
	const recipe = row.recipe as unknown as BoatSetupRecipe,
		state = row.state as unknown as BoatRecipeState;
	const expected = planBoatSetupRecipe(recipe, state.acceptedAt);
	if (
		row.id !== scope.operationId ||
		row.organizationId !== scope.organizationId ||
		row.projectId !== scope.projectId ||
		input.confirmation !== scope.projectId ||
		input.organizationId !== scope.organizationId ||
		row.phase !== "setup" ||
		state.phase !== "setup" ||
		input.expectedPhase !== "setup" ||
		recipe.organizationId !== scope.organizationId ||
		recipe.projectId !== scope.projectId ||
		recipe.operationId !== scope.operationId ||
		recipe.boatOrg !== process.env.BOAT_ORG?.trim() ||
		!recipe.boatOrg ||
		recipe.sourceDigest !== row.sourceDigest ||
		state.recipeHash !== row.recipeHash ||
		state.recipeHash !== expected.recipeHash ||
		state.templateName !== expected.templateName ||
		input.expectedSourceDigest !== row.sourceDigest ||
		input.expectedRecipeHash !== row.recipeHash ||
		input.expectedSandboxId !== state.sandboxId ||
		input.expectedExpiresAt !== row.exactExpiresAt ||
		!/^v1:[0-9]{1,10}$/.test(row.casToken) ||
		Date.parse(row.exactExpiresAt) !== state.acceptedAt + BOAT_RECIPE_MAX_MS ||
		recipe.artifacts.length !== 4 ||
		row.errorCode !== null ||
		state.machineDeleted ||
		state.cleanupOperationId
	) {
		failure();
	}
}

/** Existing-handle maintenance only. Every progress checkpoint CASes the exact live lease/token. */
async function performWithinBudget(
	api: BoatApi | (() => BoatApi),
	scope: MaintenanceScope,
	input: BoatRecipeMaintenanceRequest,
	action: BoatRecipeMaintenanceAction,
	assertBudget: () => void,
	actionDeadline: number,
) {
	assertBudget();
	let row = await readRecipeMaintenance(scope);
	assertBudget();
	assertPins(row, scope, input);
	if (
		input.expectedCasToken !== row.casToken ||
		Date.now() >= Date.parse(row.exactExpiresAt)
	) {
		failure();
	}
	const state = row.state as unknown as BoatRecipeState;
	if (
		action !== "setup-observe" &&
		state.maintenance &&
		state.maintenance.status !== "complete"
	) {
		failure("boat_recipe_maintenance_uncertain");
	}
	const owner = randomUUID();
	const claimed = await pool.query<MaintenanceOperation>(
		`UPDATE sandbox_recipe_operation o SET lease_owner=$4, lease_until=LEAST((clock_timestamp() AT TIME ZONE 'UTC')+interval '60 seconds',o.expires_at), updated_at=(clock_timestamp() AT TIME ZONE 'UTC') WHERE o.id=$1 AND o.organization_id=$2 AND o.project_id=$3 AND 'v1:'||o.xmin::text=$5 AND o.phase='setup' AND o.recipe_hash=$6 AND o.source_digest=$7 AND o.state->>'sandboxId'=$8 AND to_char(o.expires_at,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')=$9 AND o.expires_at>(clock_timestamp() AT TIME ZONE 'UTC') AND (o.lease_until IS NULL OR o.lease_until<(clock_timestamp() AT TIME ZONE 'UTC')) AND EXISTS(SELECT 1 FROM project p JOIN organization g ON g.id=p.organization_id WHERE p.id=o.project_id AND p.organization_id=o.organization_id AND p.status=$10 AND g.status=$11) RETURNING ${projection}`,
		[
			scope.operationId,
			scope.organizationId,
			scope.projectId,
			owner,
			row.casToken,
			row.recipeHash,
			row.sourceDigest,
			state.sandboxId,
			row.exactExpiresAt,
			ProjectStatus.ACTIVE,
			OrganizationStatus.ACTIVE,
		],
	);
	assertBudget();
	if (claimed.rows.length !== 1) {
		failure();
	}
	row = claimed.rows[0];
	const leaseUntil = row.leaseUntil!.getTime();
	const originalExpiry = row.exactExpiresAt;
	const assertCurrent = async () => {
		assertBudget();
		const current = await readRecipeMaintenance(scope);
		assertBudget();
		assertPins(current, scope, input);
		if (
			current.casToken !== row.casToken ||
			current.leaseOwner !== owner ||
			!current.leaseUntil ||
			current.leaseUntil.getTime() !== leaseUntil ||
			current.exactExpiresAt !== originalExpiry ||
			Date.now() >= Math.min(leaseUntil, Date.parse(originalExpiry))
		) {
			failure("boat_recipe_maintenance_lease_lost");
		}
	};
	const checkpoint = async (next: BoatRecipeState) => {
		// This CAS is also used to retain uncertainty; it cannot steal/reacquire an expired lease.
		const saved = await pool.query<MaintenanceOperation>(
			`UPDATE sandbox_recipe_operation o SET state=$6::jsonb,updated_at=(clock_timestamp() AT TIME ZONE 'UTC') WHERE o.id=$1 AND o.organization_id=$2 AND o.project_id=$3 AND o.lease_owner=$4 AND 'v1:'||o.xmin::text=$5 AND o.phase='setup' AND o.lease_until>(clock_timestamp() AT TIME ZONE 'UTC') AND o.expires_at>(clock_timestamp() AT TIME ZONE 'UTC') RETURNING ${projection}`,
			[
				scope.operationId,
				scope.organizationId,
				scope.projectId,
				owner,
				row.casToken,
				JSON.stringify(next),
			],
		);
		assertBudget();
		if (saved.rows.length !== 1) {
			failure("boat_recipe_maintenance_lease_lost");
		}
		row = saved.rows[0];
	};
	let result: Awaited<ReturnType<typeof maintainBoatRecipe>>;
	try {
		result = await maintainBoatRecipe(
			typeof api === "function" ? api() : api,
			row.recipe as unknown as BoatSetupRecipe,
			row.state as unknown as BoatRecipeState,
			action,
			{
				expiresAt: Date.parse(row.exactExpiresAt),
				leaseUntil: Math.min(leaseUntil, actionDeadline),
				assertCurrent,
				checkpoint,
			},
		);
	} catch {
		// No compensation/provider call. Any initial intent already committed is retained.
		throw new BoatRecipeError("boat_recipe_maintenance_uncertain");
	}
	const finalized = await pool.query<MaintenanceOperation>(
		`UPDATE sandbox_recipe_operation o SET state=$6::jsonb,lease_owner=NULL,lease_until=NULL,updated_at=(clock_timestamp() AT TIME ZONE 'UTC') WHERE o.id=$1 AND o.organization_id=$2 AND o.project_id=$3 AND o.lease_owner=$4 AND 'v1:'||o.xmin::text=$5 AND o.phase='setup' AND o.lease_until>(clock_timestamp() AT TIME ZONE 'UTC') AND o.expires_at>(clock_timestamp() AT TIME ZONE 'UTC') RETURNING ${projection}`,
		[
			scope.operationId,
			scope.organizationId,
			scope.projectId,
			owner,
			row.casToken,
			JSON.stringify(result.state),
		],
	);
	assertBudget();
	if (finalized.rows.length !== 1) {
		failure("boat_recipe_maintenance_lease_lost");
	}
	row = finalized.rows[0];
	return {
		row,
		maintenance: recipeMaintenanceView(
			row,
			action,
			result.observation,
			result.status,
		),
	};
}
export async function performRecipeMaintenance(
	api: BoatApi | (() => BoatApi),
	scope: MaintenanceScope,
	input: BoatRecipeMaintenanceRequest,
	action: BoatRecipeMaintenanceAction,
) {
	const start = Date.now(),
		monotonic = performance.now();
	const end = Math.min(start + 20000, Date.parse(input.expectedExpiresAt));
	if (!Number.isFinite(end) || end <= start) {
		failure("boat_recipe_maintenance_deadline_exceeded");
	}
	let expired = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const assertBudget = () => {
		const wall = Date.now(),
			age = performance.now() - monotonic;
		if (
			expired ||
			wall < start ||
			wall >= end ||
			!Number.isFinite(age) ||
			age < 0 ||
			age >= end - start
		) {
			failure("boat_recipe_maintenance_deadline_exceeded");
		}
	};
	try {
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				expired = true;
				reject(
					new BoatRecipeError("boat_recipe_maintenance_deadline_exceeded"),
				);
			}, end - start);
		});
		const result = await Promise.race([
			performWithinBudget(api, scope, input, action, assertBudget, end),
			timeout,
		]);
		assertBudget();
		return result;
	} catch (error) {
		expired = true;
		throw error;
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}
