import { HTTPException } from "hono/http-exception";

import { db, eq, ProjectStatus, tables } from "@meetploy/db";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Resources that belong to an organization and keep their data there. */
async function organizationResources(
	tx: Transaction,
	projectId: string,
): Promise<string[]> {
	const where = { projectId: { eq: projectId } };
	const columns = { id: true } as const;
	const bindings = [
		[
			"databases",
			await tx.query.projectDatabaseBinding.findFirst({ where, columns }),
		],
		[
			"sign-in",
			await tx.query.projectAuthBinding.findFirst({ where, columns }),
		],
		["state", await tx.query.projectStateBinding.findFirst({ where, columns })],
		[
			"queues",
			await tx.query.projectQueueBinding.findFirst({ where, columns }),
		],
		[
			"workflows",
			await tx.query.projectWorkflowBinding.findFirst({ where, columns }),
		],
		[
			"timers",
			await tx.query.projectTimerBinding.findFirst({ where, columns }),
		],
		[
			"caches",
			await tx.query.projectCacheBinding.findFirst({ where, columns }),
		],
		[
			"file storage",
			await tx.query.projectFileStorageBinding.findFirst({ where, columns }),
		],
	] as const;
	return bindings.flatMap(([name, binding]) => (binding ? [name] : []));
}

/**
 * Moves a project to another organization. Its resources would stay behind, so
 * a project that uses any is not moved. The lock on the project keeps other
 * moves and new bindings waiting until the check and the move are done.
 */
export async function moveProjectToOrganization(
	project: { id: string; organizationId: string },
	organizationId: string,
): Promise<typeof tables.project.$inferSelect> {
	return await db.transaction(async (tx) => {
		const [current] = await tx
			.select({
				organizationId: tables.project.organizationId,
				status: tables.project.status,
			})
			.from(tables.project)
			.where(eq(tables.project.id, project.id))
			.for("update");
		if (
			current?.organizationId !== project.organizationId ||
			current.status === ProjectStatus.DELETED
		) {
			throw new HTTPException(409, {
				message: "The project was moved or deleted in the meantime.",
			});
		}

		const resources = await organizationResources(tx, project.id);
		if (resources.length > 0) {
			throw new HTTPException(409, {
				message: `This project uses ${new Intl.ListFormat("en").format(resources)}. Their data belongs to this organization and cannot move with the project. Create a new project from the same repository in the other organization instead, or remove them from ploy.yaml and deploy the production branch before you move the project.`,
			});
		}

		const [moved] = await tx
			.update(tables.project)
			.set({ organizationId })
			.where(eq(tables.project.id, project.id))
			.returning();
		return moved;
	});
}
