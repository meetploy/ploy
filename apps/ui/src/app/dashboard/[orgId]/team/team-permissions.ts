import { canManageOrganization } from "@meetploy/shared";

export type TeamRole = "owner" | "admin" | "developer" | "viewer";

export interface TeamMemberLike {
	id: string;
	role: TeamRole;
}

export interface MemberActionState {
	canChangeRole: boolean;
	canRemove: boolean;
	lockedReason: string | null;
}

const ALL_ROLES: TeamRole[] = ["owner", "admin", "developer", "viewer"];

/** Roles the current user may invite someone as, or assign to a member. */
export function assignableRoles(
	currentRole: string | null | undefined,
): TeamRole[] {
	if (currentRole === "owner") {
		return ALL_ROLES;
	}
	if (currentRole === "admin") {
		return ALL_ROLES.filter((role) => role !== "owner");
	}
	return [];
}

export function isSoleOwner(
	member: TeamMemberLike,
	members: readonly TeamMemberLike[],
): boolean {
	return (
		member.role === "owner" &&
		members.filter((candidate) => candidate.role === "owner").length === 1
	);
}

/**
 * What the current user may do to a member. Only owners manage owners, and
 * the organization's only owner can be neither demoted nor removed, so it is
 * never left without an owner.
 */
export function memberActionState(
	currentRole: string | null | undefined,
	member: TeamMemberLike,
	members: readonly TeamMemberLike[],
): MemberActionState {
	const none = { canChangeRole: false, canRemove: false };
	if (!canManageOrganization(currentRole)) {
		return { ...none, lockedReason: null };
	}
	if (member.role === "owner" && currentRole !== "owner") {
		return { ...none, lockedReason: "Only owners can manage owners" };
	}
	if (isSoleOwner(member, members)) {
		return {
			...none,
			lockedReason:
				"The only owner cannot be removed or demoted. Make another member an owner first.",
		};
	}
	return { canChangeRole: true, canRemove: true, lockedReason: null };
}
