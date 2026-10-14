import { describe, expect, it } from "vitest";

import { getResourceDashboardPath } from "./dashboard-paths.js";

describe("getResourceDashboardPath", () => {
	const organizationId = "org1";

	it("links organizations to their overview", () => {
		expect(
			getResourceDashboardPath({
				kind: "organization",
				id: "org1",
				organizationId,
			}),
		).toBe("/dashboard/org1/overview");
	});

	it("links projects and deployments into the project tree", () => {
		expect(
			getResourceDashboardPath({
				kind: "project",
				id: "proj1",
				organizationId,
			}),
		).toBe("/dashboard/org1/proj1");
		expect(
			getResourceDashboardPath({
				kind: "deployment",
				id: "dep1",
				organizationId,
				projectId: "proj1",
			}),
		).toBe("/dashboard/org1/proj1/deployments/dep1");
		expect(
			getResourceDashboardPath({
				kind: "deployment",
				id: "dep1",
				organizationId,
			}),
		).toBe("/dashboard/org1/deployments");
	});

	it("uses the organization resource pages' query params", () => {
		expect(
			getResourceDashboardPath({
				kind: "database",
				id: "db 1",
				organizationId,
			}),
		).toBe("/dashboard/org1/databases?db=db%201");
		expect(
			getResourceDashboardPath({ kind: "queue", id: "q1", organizationId }),
		).toBe("/dashboard/org1/queues?queue=q1");
		expect(
			getResourceDashboardPath({ kind: "workflow", id: "wf1", organizationId }),
		).toBe("/dashboard/org1/workflows?workflow=wf1");
		expect(
			getResourceDashboardPath({ kind: "cache", id: "c1", organizationId }),
		).toBe("/dashboard/org1/cache?cache=c1");
		expect(
			getResourceDashboardPath({ kind: "state", id: "s1", organizationId }),
		).toBe("/dashboard/org1/state?state=s1");
		expect(
			getResourceDashboardPath({
				kind: "file_storage",
				id: "fs1",
				organizationId,
			}),
		).toBe("/dashboard/org1/file-storage?fs=fs1");
	});

	it("links domains to DNS management and custom domains to project settings", () => {
		expect(
			getResourceDashboardPath({ kind: "domain", id: "dom1", organizationId }),
		).toBe("/dashboard/org1/domains/dom1/dns");
		expect(
			getResourceDashboardPath({
				kind: "custom_domain",
				id: "cd1",
				organizationId,
				projectId: "proj1",
			}),
		).toBe("/dashboard/org1/proj1/settings/domains");
	});
});
