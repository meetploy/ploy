import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	parseServiceBindingTargetId,
	resolveServiceBindingTargets,
	ServiceBindingTargetError,
	serviceBindingTargetId,
} from "./service-bindings.js";

const findMany = vi.fn();

vi.mock("@meetploy/db", () => ({
	db: {
		query: { project: { findMany: (...args: unknown[]) => findMany(...args) } },
	},
	ProjectStatus: { ACTIVE: "active" },
}));

describe("resolveServiceBindingTargets", () => {
	beforeEach(() => {
		findMany.mockReset();
	});

	it("resolves each binding to the organization's active project", async () => {
		findMany
			.mockResolvedValueOnce([{ id: "api-project" }])
			.mockResolvedValueOnce([{ id: "auth-project" }]);

		const targets = await resolveServiceBindingTargets("org", {
			API: "api",
			AUTH: { project: "auth", branch: "staging" },
		});

		expect(targets).toEqual([
			{ bindingName: "API", targetId: "api-project#" },
			{ bindingName: "AUTH", targetId: "auth-project#staging" },
		]);
		expect(findMany).toHaveBeenCalledWith({
			where: {
				organizationId: { eq: "org" },
				name: { eq: "api" },
				status: { eq: "active" },
			},
			columns: { id: true },
			limit: 2,
		});
	});

	it("rejects a project the organization does not have", async () => {
		findMany.mockResolvedValueOnce([]);

		await expect(
			resolveServiceBindingTargets("org", { API: "api" }),
		).rejects.toThrow(
			new ServiceBindingTargetError(
				"Service binding API targets project 'api', which does not exist in this organization",
			),
		);
	});

	it("rejects a name more than one project in the organization has", async () => {
		findMany.mockResolvedValueOnce([{ id: "a" }, { id: "b" }]);

		await expect(
			resolveServiceBindingTargets("org", { API: "api" }),
		).rejects.toThrow(/more than one project/);
	});

	it("stops at the first bad target", async () => {
		findMany.mockResolvedValueOnce([]);

		await expect(
			resolveServiceBindingTargets("org", { API: "api", AUTH: "auth" }),
		).rejects.toBeInstanceOf(ServiceBindingTargetError);
		expect(findMany).toHaveBeenCalledTimes(1);
	});
});

describe("service binding target ids", () => {
	it("round-trips the project and branch", () => {
		expect(
			parseServiceBindingTargetId(serviceBindingTargetId("p", "main")),
		).toEqual({ targetProjectId: "p", targetBranch: "main" });
		expect(
			parseServiceBindingTargetId(serviceBindingTargetId("p", null)),
		).toEqual({ targetProjectId: "p", targetBranch: null });
	});
});
