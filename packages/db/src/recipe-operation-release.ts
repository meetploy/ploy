import { sql } from "drizzle-orm";

import { db } from "./db.js";
import {
	project,
	ProjectStatus,
	sandboxRecipeLeftover,
	sandboxRecipeOperation,
} from "./schema.js";

export type ReleasableRecipeOperation = Pick<
	typeof sandboxRecipeOperation.$inferSelect,
	"id" | "phase" | "state" | "errorCode" | "leaseOwner"
>;

export interface RecipeLeftovers {
	builderStatus: "none" | "unverified";
	templateStatus: "kept" | "none" | "unverified";
}

function text(value: unknown): string | null {
	return typeof value === "string" && value ? value : null;
}

/**
 * True when a builder machine may exist whose id was never saved: the create
 * request is sent under a lease and its answer is saved when the lease ends, so
 * a lease or an error without a sandbox id leaves the outcome unknown.
 */
export function isRecipeCreateUnresolved(
	operation: ReleasableRecipeOperation,
): boolean {
	return (
		!text(operation.state.sandboxId) &&
		(operation.phase !== "pending" ||
			operation.errorCode !== null ||
			operation.leaseOwner !== null)
	);
}

/** What the operation may still own, judged by its stored state alone. */
export function storedRecipeLeftovers(
	operation: ReleasableRecipeOperation,
): RecipeLeftovers {
	const { state } = operation;
	const hasBuilder = text(state.sandboxId) !== null;
	return {
		builderStatus:
			(hasBuilder && state.machineDeleted !== true) ||
			isRecipeCreateUnresolved(operation)
				? "unverified"
				: "none",
		// A template is only ever saved from a known builder.
		templateStatus: text(state.snapshotId)
			? "kept"
			: hasBuilder
				? "unverified"
				: "none",
	};
}

/**
 * Deletes a recipe operation of a deleted project so the project row can go,
 * and records what may remain at the provider in the same transaction. Does
 * nothing and returns false when the operation changed since it was read or a
 * worker holds its lease.
 */
export async function releaseRecipeOperation(
	operation: ReleasableRecipeOperation,
	leftovers: RecipeLeftovers,
): Promise<boolean> {
	const table = sandboxRecipeOperation;
	return await db.transaction(async (tx) => {
		const [released] = await tx
			.delete(table)
			.where(
				sql`${table.id} = ${operation.id}
					AND ${table.phase} = ${operation.phase}
					AND ${table.state} = ${JSON.stringify(operation.state)}::jsonb
					AND ${table.errorCode} IS NOT DISTINCT FROM ${operation.errorCode}
					AND ${table.leaseOwner} IS NOT DISTINCT FROM ${operation.leaseOwner}
					AND (${table.leaseUntil} IS NULL OR ${table.leaseUntil} < clock_timestamp() AT TIME ZONE 'UTC')
					AND EXISTS (SELECT 1 FROM ${project} WHERE ${project.id} = ${table.projectId} AND ${project.status} = ${ProjectStatus.DELETED})`,
			)
			.returning({
				organizationId: table.organizationId,
				projectId: table.projectId,
				createdAt: table.createdAt,
				providerOrg: sql<string | null>`${table.recipe}->>'boatOrg'`,
			});
		if (!released) {
			return false;
		}
		if (
			leftovers.builderStatus !== "none" ||
			leftovers.templateStatus !== "none"
		) {
			await tx.insert(sandboxRecipeLeftover).values({
				operationId: operation.id,
				organizationId: released.organizationId,
				projectId: released.projectId,
				providerOrg: released.providerOrg,
				templateName: text(operation.state.templateName),
				templateSnapshotId: text(operation.state.snapshotId),
				templateStatus: leftovers.templateStatus,
				builderSandboxId: text(operation.state.sandboxId),
				builderStatus: leftovers.builderStatus,
				operationCreatedAt: released.createdAt,
			});
		}
		return true;
	});
}
