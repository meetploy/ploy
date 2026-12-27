import { db, OrganizationStatus, ProjectStatus } from "@meetploy/db";

import type { SandboxScope } from "@meetploy/shared";

export async function authorizeSandboxScope(
	scope: SandboxScope,
): Promise<boolean> {
	const project = await db.query.project.findFirst({
		where: { id: { eq: scope.projectId } },
		columns: { organizationId: true, status: true },
		with: { organization: { columns: { status: true } } },
	});
	return Boolean(
		project &&
			project.organizationId === scope.organizationId &&
			project.status !== ProjectStatus.DELETED &&
			project.organization &&
			project.organization.status !== OrganizationStatus.DELETED,
	);
}
