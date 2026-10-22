import { afterAll, beforeEach, describe, expect, test } from "vitest";

import { AnalyticsDimension, db, eq, tables } from "@meetploy/db";

import { sumBreakdown } from "./analytics-breakdown.js";

const ORG_ID = "bd-org";
const PROJECT_A = "bd-project-a";
const PROJECT_B = "bd-project-b";
const DEPLOYMENT_A = "bd-deployment-a";
const DEPLOYMENT_B = "bd-deployment-b";
const HOUR = new Date("2026-03-01T10:00:00.000Z");

async function cleanup(): Promise<void> {
	await db.delete(tables.analyticsBreakdown);

	for (const id of [DEPLOYMENT_A, DEPLOYMENT_B]) {
		await db.delete(tables.deployment).where(eq(tables.deployment.id, id));
	}
	for (const id of [PROJECT_A, PROJECT_B]) {
		await db.delete(tables.project).where(eq(tables.project.id, id));
	}
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
}

async function seedProject(
	projectId: string,
	deploymentId: string,
): Promise<void> {
	await db.insert(tables.project).values({
		id: projectId,
		name: projectId,
		organizationId: ORG_ID,
		deploymentUrl: `${projectId}.example.test`,
	});
	await db.insert(tables.deployment).values({
		id: deploymentId,
		projectId,
		commitSha: "abc123",
		commitMessage: "test",
		branch: "main",
		sanitizedBranch: "main",
		url: `${projectId}.example.test`,
	});
}

describe("sumBreakdown", () => {
	beforeEach(async () => {
		await cleanup();
		await db.insert(tables.organization).values({ id: ORG_ID, name: "bd" });
		await seedProject(PROJECT_A, DEPLOYMENT_A);
		await seedProject(PROJECT_B, DEPLOYMENT_B);

		await db.insert(tables.analyticsBreakdown).values([
			{
				deploymentId: DEPLOYMENT_A,
				periodStart: HOUR,
				dimension: AnalyticsDimension.PATH,
				key: "/pricing",
				count: 5,
			},
			{
				deploymentId: DEPLOYMENT_A,
				periodStart: new Date("2026-03-01T11:00:00.000Z"),
				dimension: AnalyticsDimension.PATH,
				key: "/pricing",
				count: 3,
			},
			{
				deploymentId: DEPLOYMENT_A,
				periodStart: HOUR,
				dimension: AnalyticsDimension.PATH,
				key: "/docs",
				count: 1,
			},
			{
				deploymentId: DEPLOYMENT_B,
				periodStart: HOUR,
				dimension: AnalyticsDimension.PATH,
				key: "/other",
				count: 9,
			},
			{
				deploymentId: DEPLOYMENT_A,
				periodStart: HOUR,
				dimension: AnalyticsDimension.ORIGIN,
				key: "direct",
				count: 7,
			},
		]);
	});

	afterAll(async () => {
		await cleanup();
	});

	test("sums a dimension across hourly buckets, most frequent first", async () => {
		const rows = await sumBreakdown(
			[PROJECT_A],
			AnalyticsDimension.PATH,
			new Date("2026-01-01T00:00:00.000Z"),
		);

		expect(rows).toEqual([
			{ key: "/pricing", count: 8 },
			{ key: "/docs", count: 1 },
		]);
	});

	test("spans multiple projects", async () => {
		const rows = await sumBreakdown(
			[PROJECT_A, PROJECT_B],
			AnalyticsDimension.PATH,
			new Date("2026-01-01T00:00:00.000Z"),
		);

		expect(rows[0]).toEqual({ key: "/other", count: 9 });
		expect(rows).toHaveLength(3);
	});

	test("respects the limit", async () => {
		const rows = await sumBreakdown(
			[PROJECT_A],
			AnalyticsDimension.PATH,
			new Date("2026-01-01T00:00:00.000Z"),
			1,
		);

		expect(rows).toHaveLength(1);
	});

	test("filters by dimension and by period", async () => {
		const origins = await sumBreakdown(
			[PROJECT_A],
			AnalyticsDimension.ORIGIN,
			new Date("2026-01-01T00:00:00.000Z"),
		);
		expect(origins).toEqual([{ key: "direct", count: 7 }]);

		const recent = await sumBreakdown(
			[PROJECT_A],
			AnalyticsDimension.PATH,
			new Date("2026-03-01T10:30:00.000Z"),
		);
		expect(recent).toEqual([{ key: "/pricing", count: 3 }]);
	});

	test("returns nothing when given no projects", async () => {
		expect(
			await sumBreakdown([], AnalyticsDimension.PATH, new Date(0)),
		).toEqual([]);
	});
});
