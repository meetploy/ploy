import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	assertOrganizationManager,
	requireProjectOrgRole,
	requireProjectOrgRoleForMutations,
} from "./organization-role.js";

import type { ServerTypes } from "@/vars.js";
import type { Context, Next } from "hono";

const { findMembership, findProject } = vi.hoisted(() => ({
	findMembership: vi.fn(),
	findProject: vi.fn(),
}));

vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			project: { findFirst: findProject },
			userOrganization: { findFirst: findMembership },
		},
	},
	OrganizationStatus: { DELETED: "deleted" },
	ProjectStatus: { DELETED: "deleted" },
}));

function membership(role: string, status = "active") {
	return {
		role,
		organization: { id: "org-1", status },
	};
}

describe("organization role authorization", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it.each(["owner", "admin"])("allows %s roles", async (role) => {
		findMembership.mockResolvedValue(membership(role));

		await expect(
			assertOrganizationManager("user-1", "org-1"),
		).resolves.toMatchObject({ role });
	});

	it.each(["developer", "viewer"])("rejects %s roles", async (role) => {
		findMembership.mockResolvedValue(membership(role));

		await expect(
			assertOrganizationManager("user-1", "org-1"),
		).rejects.toMatchObject({ status: 403 });
	});

	it("does not expose missing or deleted organizations", async () => {
		findMembership.mockResolvedValueOnce(undefined);
		await expect(
			assertOrganizationManager("user-1", "org-1"),
		).rejects.toMatchObject({ status: 404 });

		findMembership.mockResolvedValueOnce(membership("owner", "deleted"));
		await expect(
			assertOrganizationManager("user-1", "org-1"),
		).rejects.toMatchObject({ status: 404 });
	});

	it("resolves project-scoped authorization through its organization", async () => {
		findProject.mockResolvedValue({ organizationId: "org-1" });
		findMembership.mockResolvedValue(membership("admin"));
		const next = vi.fn<Next>();
		const context = {
			get: vi.fn().mockReturnValue({ id: "user-1" }),
			req: { param: vi.fn().mockReturnValue("project-1") },
		} as unknown as Context<ServerTypes>;

		await requireProjectOrgRole()(context, next);

		expect(findProject).toHaveBeenCalledWith({
			where: {
				id: { eq: "project-1" },
				status: { ne: "deleted" },
			},
			columns: { organizationId: true },
		});
		expect(findMembership).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					userId: { eq: "user-1" },
					organizationId: { eq: "org-1" },
				},
			}),
		);
		expect(next).toHaveBeenCalledOnce();
	});

	it("guards router mutations while leaving reads accessible", async () => {
		findProject.mockResolvedValue({ organizationId: "org-1" });
		findMembership.mockResolvedValue(membership("admin"));
		const app = new Hono<ServerTypes>();
		app.use("*", async (c, next) => {
			c.set("user", {
				id: "user-1",
				name: "Test User",
				email: "test@example.com",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
				image: null,
			});
			await next();
		});
		app.use("/:projectId/*", requireProjectOrgRoleForMutations());
		app.get("/:projectId", (c) => c.text("read"));
		app.patch("/:projectId/settings", (c) => c.text("write"));

		const readResponse = await app.request("/project-1");
		expect(readResponse.status).toBe(200);
		expect(findProject).not.toHaveBeenCalled();

		const writeResponse = await app.request("/project-1/settings", {
			method: "PATCH",
		});
		expect(writeResponse.status).toBe(200);
		expect(findProject).toHaveBeenCalledOnce();
		expect(findMembership).toHaveBeenCalledOnce();
	});

	it("guards deletion on the bare project path", async () => {
		findProject.mockResolvedValue({ organizationId: "org-1" });
		const app = new Hono<ServerTypes>();
		app.use("*", async (c, next) => {
			c.set("user", {
				id: "user-1",
				name: "Test User",
				email: "test@example.com",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
				image: null,
			});
			await next();
		});
		app.use(
			"/:id/*",
			requireProjectOrgRoleForMutations("id", ["PATCH", "DELETE"]),
		);
		app.delete("/:id", (c) => c.text("deleted"));

		findMembership.mockResolvedValue(membership("developer"));
		const memberResponse = await app.request("/project-1", {
			method: "DELETE",
		});
		expect(memberResponse.status).toBe(403);

		findMembership.mockResolvedValue(membership("owner"));
		const ownerResponse = await app.request("/project-1", {
			method: "DELETE",
		});
		expect(ownerResponse.status).toBe(200);
	});
});
