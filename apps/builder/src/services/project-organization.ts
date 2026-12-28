import { and, db, eq, tables } from "@meetploy/db";

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface ProjectOwner {
	id: string;
	organizationId: string;
}

/**
 * Writes a binding while the project belongs to the organization whose
 * resources the deployment uses. Moving a project waits for this lock, so it
 * sees the binding; after a move nothing is written.
 */
export async function writeForOrganization(
	project: ProjectOwner,
	write: (tx: Transaction) => Promise<void>,
): Promise<void> {
	await db.transaction(async (tx) => {
		const [owned] = await tx
			.select({ id: tables.project.id })
			.from(tables.project)
			.where(
				and(
					eq(tables.project.id, project.id),
					eq(tables.project.organizationId, project.organizationId),
				),
			)
			.for("share");
		if (!owned) {
			throw new Error(
				"The project was moved to another organization during this deployment. Deploy it again.",
			);
		}
		await write(tx);
	});
}
