import { describe, expect, it } from "vitest";

import {
	assignableRoles,
	isSoleOwner,
	memberActionState,
	type TeamMemberLike,
} from "./team-permissions.js";

const owner: TeamMemberLike = { id: "m-owner", role: "owner" };
const secondOwner: TeamMemberLike = { id: "m-owner-2", role: "owner" };
const admin: TeamMemberLike = { id: "m-admin", role: "admin" };
const developer: TeamMemberLike = { id: "m-dev", role: "developer" };

describe("assignableRoles", () => {
	it("lets owners assign every role", () => {
		expect(assignableRoles("owner")).toEqual([
			"owner",
			"admin",
			"developer",
			"viewer",
		]);
	});

	it("never lets admins grant owner", () => {
		expect(assignableRoles("admin")).toEqual(["admin", "developer", "viewer"]);
	});

	it("gives developers, viewers and unknown roles nothing", () => {
		expect(assignableRoles("developer")).toEqual([]);
		expect(assignableRoles("viewer")).toEqual([]);
		expect(assignableRoles(undefined)).toEqual([]);
	});
});

describe("isSoleOwner", () => {
	it("is true only for the single owner", () => {
		expect(isSoleOwner(owner, [owner, admin])).toBe(true);
		expect(isSoleOwner(owner, [owner, secondOwner])).toBe(false);
		expect(isSoleOwner(admin, [owner, admin])).toBe(false);
	});
});

describe("memberActionState", () => {
	it("locks the only owner, including for themselves", () => {
		const state = memberActionState("owner", owner, [owner, admin, developer]);
		expect(state.canChangeRole).toBe(false);
		expect(state.canRemove).toBe(false);
		expect(state.lockedReason).toMatch(/only owner/);
	});

	it("lets an owner manage another owner when two exist", () => {
		expect(
			memberActionState("owner", secondOwner, [owner, secondOwner]),
		).toEqual({ canChangeRole: true, canRemove: true, lockedReason: null });
	});

	it("stops admins from managing owners", () => {
		const state = memberActionState("admin", secondOwner, [owner, secondOwner]);
		expect(state.canChangeRole).toBe(false);
		expect(state.canRemove).toBe(false);
		expect(state.lockedReason).toBe("Only owners can manage owners");
	});

	it("lets admins manage non-owners", () => {
		expect(memberActionState("admin", developer, [owner, developer])).toEqual({
			canChangeRole: true,
			canRemove: true,
			lockedReason: null,
		});
	});

	it("gives developers and viewers no actions", () => {
		for (const role of ["developer", "viewer", undefined]) {
			expect(memberActionState(role, developer, [owner, developer])).toEqual({
				canChangeRole: false,
				canRemove: false,
				lockedReason: null,
			});
		}
	});
});
