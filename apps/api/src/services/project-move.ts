import { HTTPException } from "hono/http-exception";

import {
	db,
	eq,
	ProjectStatus,
	RepositoryProvider,
	tables,
} from "@meetploy/db";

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

/** Says what to do instead, and what the project loses when it moves anyway. */
async function moveAdvice(
	tx: Transaction,
	projectId: string,
	resources: string[],
): Promise<string> {
	const project = await tx.query.project.findFirst({
		where: { id: { eq: projectId } },
		columns: {},
		with: { repository: { columns: { provider: true } } },
	});
	const agentState = await tx.query.projectStateBinding.findFirst({
		where: {
			projectId: { eq: projectId },
			bindingName: { eq: "PLOY_AGENT_STATE" },
		},
		columns: { id: true },
	});
	const uses = (...names: string[]) =>
		names.some((name) => resources.includes(name));

	return [
		`This project uses ${new Intl.ListFormat("en").format(resources)}. Their data belongs to this organization and cannot move with the project.`,
		"Create a new project in the other organization instead. It starts without this data.",
		project?.repository?.provider === RepositoryProvider.PLOY &&
			"Copy the code to a repository of that organization first, because a Ploy Git repository belongs to one organization.",
		"To move this project without the data, remove these sections from ploy.yaml and deploy the production branch. Keep ploy.yaml with its other settings, such as its kind: an empty or missing file removes nothing.",
		uses("databases") &&
			"Remove their migration files in the same change, or the deployment fails and the running version loses its database.",
		agentState &&
			"agentSDK adds state, workflows, timers and file storage, so remove it too.",
		uses("sign-in") &&
			"Removing sign-in permanently deletes its settings, its signing secret and the social login credentials.",
		uses("queues", "workflows", "timers") &&
			"Messages, workflow runs and timers that are still waiting are not cancelled. They may run later if you add these sections again.",
	]
		.filter(Boolean)
		.join(" ");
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
				message: await moveAdvice(tx, project.id, resources),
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
