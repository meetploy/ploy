import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import {
	db,
	inArray,
	OrganizationPlan,
	tables,
	withStatementTimeout,
} from "@meetploy/db";

import { processLogRetentionJob } from "./log-retention.js";

import type * as MeetployDb from "@meetploy/db";

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal<typeof MeetployDb>();
	return {
		...actual,
		withStatementTimeout: vi.fn(actual.withStatementTimeout),
	};
});

const DAY_MS = 24 * 60 * 60 * 1000;

const PLANS = [
	OrganizationPlan.FREE,
	OrganizationPlan.PRO,
	OrganizationPlan.ENTERPRISE,
];

const orgId = (plan: OrganizationPlan) => `rettest-org-${plan}`;
const projectId = (plan: OrganizationPlan) => `rettest-project-${plan}`;
const deploymentId = (plan: OrganizationPlan) => `rettest-deployment-${plan}`;
const extraDeploymentId = "rettest-deployment-free-extra";
const allDeploymentIds = [...PLANS.map(deploymentId), extraDeploymentId];

async function insertRequestLog(
	id: string,
	plan: OrganizationPlan,
	ageDays: number,
): Promise<void> {
	await db.insert(tables.requestLog).values({
		id,
		deploymentId: deploymentId(plan),
		method: "GET",
		path: "/",
		url: "https://example.test/",
		headers: {},
		timestamp: new Date(Date.now() - ageDays * DAY_MS),
	});
}

async function insertLiveLog(
	id: string,
	plan: OrganizationPlan,
	ageDays: number,
): Promise<void> {
	await db.insert(tables.liveLog).values({
		id,
		deploymentId: deploymentId(plan),
		requestUrl: "https://example.test/",
		message: { message: "hello" },
		createdAt: new Date(Date.now() - ageDays * DAY_MS),
	});
}

async function cleanup(): Promise<void> {
	await db
		.delete(tables.requestLog)
		.where(inArray(tables.requestLog.deploymentId, allDeploymentIds));
	await db
		.delete(tables.liveLog)
		.where(inArray(tables.liveLog.deploymentId, allDeploymentIds));
	await db
		.delete(tables.deployment)
		.where(inArray(tables.deployment.id, allDeploymentIds));
	await db
		.delete(tables.project)
		.where(inArray(tables.project.id, PLANS.map(projectId)));
	await db
		.delete(tables.organization)
		.where(inArray(tables.organization.id, PLANS.map(orgId)));
}

describe("log retention", () => {
	beforeEach(async () => {
		await cleanup();

		for (const plan of PLANS) {
			await db
				.insert(tables.organization)
				.values({ id: orgId(plan), name: `Retention ${plan}`, plan });
			await db.insert(tables.project).values({
				id: projectId(plan),
				name: `rettest-${plan}`,
				organizationId: orgId(plan),
				deploymentUrl: `rettest-${plan}.example.test`,
			});
			await db.insert(tables.deployment).values({
				id: deploymentId(plan),
				projectId: projectId(plan),
				commitSha: "abc123",
				commitMessage: "test",
				branch: "main",
				sanitizedBranch: "main",
				url: `rettest-${plan}.example.test`,
			});
		}
	});

	afterAll(async () => {
		await cleanup();
	});

	test("deletes request logs past each plan's retention window", async () => {
		await insertRequestLog("ret-free-old", OrganizationPlan.FREE, 5);
		await insertRequestLog("ret-free-recent", OrganizationPlan.FREE, 1);
		await insertRequestLog("ret-pro-mid", OrganizationPlan.PRO, 30);
		await insertRequestLog("ret-pro-old", OrganizationPlan.PRO, 120);
		await insertRequestLog("ret-ent-old", OrganizationPlan.ENTERPRISE, 1000);

		await processLogRetentionJob();

		const remaining = await db.query.requestLog.findMany({
			where: { deploymentId: { in: PLANS.map(deploymentId) } },
			columns: { id: true },
		});

		expect(remaining.map((r) => r.id).sort()).toEqual([
			"ret-ent-old",
			"ret-free-recent",
			"ret-pro-mid",
		]);
	});

	test("retains live logs by plan and createdAt, independently of timestamp", async () => {
		await insertLiveLog("ret-live-free-old", OrganizationPlan.FREE, 5);
		await insertLiveLog("ret-live-free-recent", OrganizationPlan.FREE, 1);
		await insertLiveLog("ret-live-pro-mid", OrganizationPlan.PRO, 30);
		await insertLiveLog("ret-live-pro-old", OrganizationPlan.PRO, 120);
		await insertLiveLog("ret-live-ent-old", OrganizationPlan.ENTERPRISE, 1000);
		await db.insert(tables.liveLog).values({
			id: "ret-live-old-timestamp",
			deploymentId: deploymentId(OrganizationPlan.FREE),
			requestUrl: "https://example.test/",
			message: {},
			createdAt: new Date(),
			timestamp: new Date(Date.now() - 100 * DAY_MS),
		});

		await processLogRetentionJob();
		// Repeat after draining eligible logs: other plans' older rows must survive.
		await processLogRetentionJob();

		const remaining = await db.query.liveLog.findMany({
			where: { deploymentId: { in: allDeploymentIds } },
			columns: { id: true },
		});
		expect(remaining.map((row) => row.id).sort()).toEqual([
			"ret-live-ent-old",
			"ret-live-free-recent",
			"ret-live-old-timestamp",
			"ret-live-pro-mid",
		]);
	});

	test("bounds live-log batches across deployments and drains subsequent batches", async () => {
		await db.insert(tables.deployment).values({
			id: extraDeploymentId,
			projectId: projectId(OrganizationPlan.FREE),
			commitSha: "def456",
			commitMessage: "test",
			branch: "main",
			sanitizedBranch: "main",
			url: "rettest-extra.example.test",
		});
		for (const id of [deploymentId(OrganizationPlan.FREE), extraDeploymentId]) {
			await db.insert(tables.liveLog).values(
				Array.from({ length: 2001 }, (_, index) => ({
					id: `${id}-${index}`,
					deploymentId: id,
					requestUrl: "https://example.test/",
					message: {},
					createdAt: new Date(Date.now() - 5 * DAY_MS),
				})),
			);
		}
		vi.mocked(withStatementTimeout).mockClear();

		await processLogRetentionJob();

		const results = (await Promise.all(
			vi
				.mocked(withStatementTimeout)
				.mock.results.map((result) => result.value),
		)) as { rowCount: number | null }[];
		expect(
			results
				.map((result) => result.rowCount)
				.filter((count) => (count ?? 0) > 0),
		).toEqual([2000, 2000, 2]);
		const remaining = await db.query.liveLog.findMany({
			where: { deploymentId: { in: allDeploymentIds } },
			columns: { id: true },
		});
		expect(remaining).toEqual([]);
	});

	test("keeps cleaning other tables when one step fails", async () => {
		await insertRequestLog("ret-fail-free-old", OrganizationPlan.FREE, 5);
		await insertRequestLog("ret-fail-pro-old", OrganizationPlan.PRO, 120);
		await insertLiveLog("ret-fail-free-live-old", OrganizationPlan.FREE, 5);

		// The first statement is the free plan's request_log delete.
		vi.mocked(withStatementTimeout).mockRejectedValueOnce(
			new Error("canceling statement due to statement timeout"),
		);

		await expect(processLogRetentionJob()).rejects.toThrow(
			"Log retention steps failed: free:request_log",
		);

		const remainingRequestLogs = await db.query.requestLog.findMany({
			where: { deploymentId: { in: PLANS.map(deploymentId) } },
			columns: { id: true },
		});
		expect(remainingRequestLogs.map((r) => r.id)).toEqual([
			"ret-fail-free-old",
		]);

		const remainingLiveLogs = await db.query.liveLog.findMany({
			where: { deploymentId: { in: PLANS.map(deploymentId) } },
			columns: { id: true },
		});
		expect(remainingLiveLogs).toEqual([]);
	});
});
