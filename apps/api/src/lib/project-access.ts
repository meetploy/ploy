import { HTTPException } from "hono/http-exception";

import { db, OrganizationStatus, ProjectStatus } from "@meetploy/db";

/**
 * The project, if `userId` is a member of the organization that owns it.
 * Throws 404 otherwise, so a project in another organization is
 * indistinguishable from one that does not exist.
 */
export async function verifyProjectAccess(userId: string, projectId: string) {
	const userOrgs = await db.query.userOrganization.findMany({
		where: { userId },
		with: { organization: true },
	});

	const organizations = userOrgs.flatMap((uo) =>
		uo.organization && uo.organization.status !== OrganizationStatus.DELETED
			? [uo.organization]
			: [],
	);

	const project = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId: { in: organizations.map((org) => org.id) },
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	const organization = organizations.find(
		(org) => org.id === project.organizationId,
	);

	return {
		projectId: project.id,
		organizationId: project.organizationId,
		organizationPlan: organization?.plan ?? null,
		latestDeploymentId: project.latestDeploymentId,
		requestLogs: project.requestLogs,
	};
}
