import {
	db,
	getSandboxMachineTypeOrganizations,
	OrganizationStatus,
	ProjectStatus,
} from "@meetploy/db";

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

/**
 * Whether the organization is on the platform's list for machine sizes above
 * `small`. The scope went through `authorizeSandboxScope`, so its organization
 * is the one that owns the project. Read on every call: a change to the list
 * applies to the next start.
 */
export async function allowsSandboxMachineTypes(
	scope: Pick<SandboxScope, "organizationId">,
): Promise<boolean> {
	return (await getSandboxMachineTypeOrganizations()).includes(
		scope.organizationId,
	);
}
