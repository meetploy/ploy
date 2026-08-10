export const ORG_MANAGER_ROLES = ["owner", "admin"] as const;

export type OrgManagerRole = (typeof ORG_MANAGER_ROLES)[number];

/**
 * Owners and admins may perform destructive or organization-wide actions
 * (deleting resources, resetting databases, moving projects, managing members).
 */
export function canManageOrganization(
	role: string | null | undefined,
): role is OrgManagerRole {
	return ORG_MANAGER_ROLES.includes(role as OrgManagerRole);
}
