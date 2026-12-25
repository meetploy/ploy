import { ResponseError } from "@boatdev/sdk";
import { HTTPException } from "hono/http-exception";

import {
	db,
	isRecipeCreateUnresolved,
	ProjectStatus,
	releaseRecipeOperation,
	sql,
	storedRecipeLeftovers,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { mutateRecipeOperation } from "./boat-recipe-routes.js";

import type { BoatRecipeState } from "./boat-recipe.js";
import type { BoatApi } from "@boatdev/sdk";

type Operation = typeof tables.sandboxRecipeOperation.$inferSelect;

function stateOf(row: Operation): BoatRecipeState {
	return row.state as unknown as BoatRecipeState;
}

async function namedSnapshotExists(
	api: BoatApi,
	name: string,
): Promise<boolean> {
	try {
		await api.getNamedSnapshot(
			{ name },
			{ signal: AbortSignal.timeout(20_000) },
		);
		return true;
	} catch (error) {
		if (error instanceof ResponseError && error.response.status === 404) {
			return false;
		}
		throw error;
	}
}

/**
 * Settles one recipe operation of a deleted project and deletes its row, which
 * lets the project cleanup finish. Returns false while something still has to
 * happen first; the next sweep continues from the persisted state.
 */
async function settleRecipeOperation(
	operationId: string,
	api: BoatApi | null,
): Promise<boolean> {
	let row = await db.query.sandboxRecipeOperation.findFirst({
		where: { id: operationId },
	});
	if (!row || (row.leaseUntil && row.leaseUntil > new Date())) {
		return false;
	}
	if (!api) {
		return await releaseRecipeOperation(row, storedRecipeLeftovers(row));
	}

	// Replaying the create under its own idempotency key returns the machine a
	// lost answer was about. Past the deadline the key is not replayed: that
	// could start a new machine, so the outcome is recorded instead.
	if (
		stateOf(row).phase === "pending" &&
		isRecipeCreateUnresolved(row) &&
		row.expiresAt > new Date()
	) {
		row = await mutateRecipeOperation(row, api, false, true);
		if (row.phase === "pending") {
			return false;
		}
	}
	if (stateOf(row).sandboxId && !stateOf(row).machineDeleted) {
		row = await mutateRecipeOperation(row, api, true, true);
		const { machineDeleted, cleanupErrorCode } = stateOf(row);
		if (
			!machineDeleted &&
			cleanupErrorCode !== "boat_recipe_cleanup_requires_reconciled_sandbox"
		) {
			return false;
		}
	}
	const leftovers = storedRecipeLeftovers(row);
	if (leftovers.templateStatus !== "none") {
		leftovers.templateStatus = (await namedSnapshotExists(
			api,
			stateOf(row).templateName,
		))
			? "kept"
			: "none";
	}
	return await releaseRecipeOperation(row, leftovers);
}

/**
 * Deletes the builder machines of deleted projects' recipe operations and then
 * the operations themselves. The approved named snapshot is kept: nothing here
 * can prove that no other installation launches from it, so its name is
 * recorded in `sandbox_recipe_leftover`. `api` is null without the Boat
 * provider; the stored state then decides what is recorded.
 */
export async function settleDeletedProjectRecipes(
	api: BoatApi | null,
): Promise<number> {
	const operations = await db.query.sandboxRecipeOperation.findMany({
		where: {
			RAW: (operation) =>
				sql`EXISTS (SELECT 1 FROM ${tables.project} WHERE ${tables.project.id} = ${operation.projectId} AND ${tables.project.status} = ${ProjectStatus.DELETED})`,
		},
		columns: { id: true },
		orderBy: { updatedAt: "asc" },
	});
	let settled = 0;
	const failures: { operationId: string; error: string }[] = [];
	for (const { id } of operations) {
		try {
			settled += Number(await settleRecipeOperation(id, api));
		} catch (error) {
			// Another worker took the operation; the next sweep looks again.
			if (error instanceof HTTPException && error.status === 409) {
				continue;
			}
			failures.push({
				operationId: id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (failures.length > 0) {
		logger.warn("Could not settle recipe operations of deleted projects", {
			count: failures.length,
			...failures[0],
		});
	}
	return settled;
}
