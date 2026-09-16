import { db, DeploymentStatus, sql } from "@meetploy/db";

import type { SQL, tables } from "@meetploy/db";

export const IN_PROGRESS_STATUSES = [
	DeploymentStatus.PENDING,
	DeploymentStatus.SYNCING,
	DeploymentStatus.BUILDING,
	DeploymentStatus.UPLOADING,
];

// All branches share the project build directory, so queue them together.
// The ID breaks timestamp ties consistently across builder instances.
function hasNoPredecessor(deployment: typeof tables.deployment): SQL {
	return sql`not exists (
		select 1 from deployment predecessor
		where predecessor.project_id = ${deployment.projectId}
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
