import { beforeEach, describe, expect, test, vi } from "vitest";

import { allowsSandboxMachineTypes, authorizeSandboxScope } from "./scope.js";

const { findProject, listed } = vi.hoisted(() => ({
	findProject: vi.fn(),
	listed: vi.fn(),
}));

vi.mock("@meetploy/db", () => ({
	db: { query: { project: { findFirst: findProject } } },
	getSandboxMachineTypeOrganizations: listed,
	ProjectStatus: { DELETED: "deleted" },
	OrganizationStatus: { DELETED: "deleted" },
}));

const scope = {
	organizationId: "org",
	projectId: "project",
	externalId: "sandbox",
	bindingName: "Sandbox",
};

describe("sandbox scope authorization", () => {
	beforeEach(() => vi.resetAllMocks());

	test("accepts the current owner of an active project", async () => {
		findProject.mockResolvedValue({
			organizationId: "org",
			status: "active",
			organization: { status: "active" },
		});
		await expect(authorizeSandboxScope(scope)).resolves.toBe(true);
		expect(findProject).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { id: { eq: "project" } },
			}),
		);
	});

	test.each([
		undefined,
		{
			organizationId: "new-org",
			status: "active",
			organization: { status: "active" },
		},
		{
			organizationId: "org",
			status: "deleted",
			organization: { status: "active" },
		},
		{
			organizationId: "org",
			status: "active",
			organization: { status: "deleted" },
		},
		{ organizationId: "org", status: "active", organization: null },
	])(
		"rejects removed, transferred, or deleted ownership: %j",
		async (project) => {
			findProject.mockResolvedValue(project);
			await expect(authorizeSandboxScope(scope)).resolves.toBe(false);
		},
	);

	test("does not reuse authorization after a project moves", async () => {
		findProject.mockResolvedValueOnce({
			organizationId: "org",
			status: "active",
			organization: { status: "active" },
		});
		findProject.mockResolvedValueOnce({
			organizationId: "new-org",
			status: "active",
			organization: { status: "active" },
		});
		await expect(authorizeSandboxScope(scope)).resolves.toBe(true);
		await expect(authorizeSandboxScope(scope)).resolves.toBe(false);
	});
});

test("machine sizes are allowed by the scope's organization, read again on every call", async () => {
	listed.mockResolvedValue([]);
	expect(await allowsSandboxMachineTypes(scope)).toBe(false);
	listed.mockResolvedValue(["other", "org"]);
	expect(await allowsSandboxMachineTypes(scope)).toBe(true);
	expect(await allowsSandboxMachineTypes({ organizationId: "or" })).toBe(false);
	expect(listed).toHaveBeenCalledTimes(3);
});
