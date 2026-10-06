import { sql, type SQL } from "drizzle-orm";

import { OrganizationStatus, ProjectStatus } from "@meetploy/db";

/**
 * SQL predicate that is true only while the work's organization is active and,
 * when the work records the project that produced it, that project and its
 * organization are active too.
 *
 * Deleting a project or organization only soft-deletes it; the rows stay until
 * the builder's cleanup hard-deletes them. Without this check, queued work for
 * a deleted project keeps executing in the meantime.
 *
 * Built per call: Drizzle mutates an embedded SQL fragment's AST, so a shared
 * instance would corrupt across statements.
 */
export function activeScopeSql(organizationId: SQL, projectId: SQL): SQL {
	return sql`(
		exists (
			select 1 from organization active_org
			where active_org.id = ${organizationId}
				and active_org.status = ${OrganizationStatus.ACTIVE}
		)
		and (
			${projectId} is null
			or exists (
				select 1 from project active_project
				join organization active_project_org
					on active_project_org.id = active_project.organization_id
				where active_project.id = ${projectId}
					and active_project.status = ${ProjectStatus.ACTIVE}
					and active_project_org.status = ${OrganizationStatus.ACTIVE}
			)
		)
	)`;
}

export const INACTIVE_SCOPE_ERROR = "Project or organization has been deleted";
