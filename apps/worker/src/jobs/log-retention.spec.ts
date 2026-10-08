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
		.where(inArray(tables.requestLog.deploymentId, PLANS.map(deploymentId)));
	await db
		.delete(tables.liveLog)
		.where(inArray(tables.liveLog.deploymentId, PLANS.map(deploymentId)));
	await db
		.delete(tables.deployment)
		.where(inArray(tables.deployment.id, PLANS.map(deploymentId)));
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
