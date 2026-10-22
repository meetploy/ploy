import { db, DeploymentStatus, sql } from "@meetploy/db";

import { executorConfig } from "./executor/config.js";

import type { SQL, tables } from "@meetploy/db";

export const IN_PROGRESS_STATUSES = [
	DeploymentStatus.PENDING,
	DeploymentStatus.SYNCING,
	DeploymentStatus.BUILDING,
	DeploymentStatus.UPLOADING,
];

// Sandboxed branches have independent workspaces. Local builds share a project directory.
// The ID breaks timestamp ties consistently across builder instances.
function hasNoPredecessor(deployment: typeof tables.deployment): SQL {
	const { mode, organizations } = executorConfig();
	const sandbox =
		mode === "sandbox"
			? organizations.length
				? sql`exists (select 1 from project p where p.id = ${deployment.projectId} and p.organization_id in (${sql.join(
						organizations.map((id) => sql`${id}`),
						sql`, `,
					)}))`
				: sql`true`
			: sql`false`;
	return sql`not exists (
		select 1 from deployment predecessor
		where predecessor.project_id = ${deployment.projectId}
		and (not (${sandbox}) or predecessor.branch = ${deployment.branch})
		and predecessor.status in (${sql.join(
			IN_PROGRESS_STATUSES.map((status) => sql`${status}`),
			sql`, `,
		)})
		and (predecessor.created_at, predecessor.id) < (${deployment.createdAt}, ${deployment.id})
	)`;
}

export async function findPendingDeployments(limit: number) {
	return await db.query.deployment.findMany({
		where: {
			status: { eq: DeploymentStatus.PENDING },
			RAW: hasNoPredecessor,
		},
		orderBy: (deployment, { asc }) => [
			asc(deployment.createdAt),
			asc(deployment.id),
		],
		limit,
		with: { project: { with: { repository: true } } },
	});
}

export async function isNextDeployment(deploymentId: string): Promise<boolean> {
	const deployment = await db.query.deployment.findFirst({
		columns: { id: true },
		where: {
			id: { eq: deploymentId },
			status: { in: IN_PROGRESS_STATUSES },
			RAW: hasNoPredecessor,
		},
	});
	return deployment !== undefined;
}
