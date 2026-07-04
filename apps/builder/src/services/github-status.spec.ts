import { describe, expect, test } from "vitest";

import { latestDeploymentPerProject } from "./github-status.js";

function deployment(projectId: string, createdAt: string, status: string) {
	return { projectId, createdAt: new Date(createdAt), status };
}

describe("latestDeploymentPerProject", () => {
	test("returns one deployment per project", () => {
		const result = latestDeploymentPerProject([
			deployment("a", "2026-01-01T00:00:00Z", "success"),
			deployment("b", "2026-01-01T00:00:00Z", "failure"),
		]);

		expect(result).toHaveLength(2);
	});

	test("keeps only the most recent deployment when a project is re-run", () => {
		const result = latestDeploymentPerProject([
			deployment("a", "2026-01-01T00:00:00Z", "failure"),
			deployment("a", "2026-01-01T01:00:00Z", "success"),
			deployment("b", "2026-01-01T00:00:00Z", "success"),
		]);

		expect(result).toHaveLength(2);
		const projectA = result.find((d) => d.projectId === "a");
		expect(projectA?.status).toBe("success");
	});

	test("keeps the most recent deployment regardless of input order", () => {
		const result = latestDeploymentPerProject([
			deployment("a", "2026-01-01T02:00:00Z", "failure"),
			deployment("a", "2026-01-01T01:00:00Z", "success"),
		]);

		expect(result).toHaveLength(1);
		expect(result[0].status).toBe("failure");
	});

	test("returns an empty array for no deployments", () => {
		expect(latestDeploymentPerProject([])).toEqual([]);
	});
});
