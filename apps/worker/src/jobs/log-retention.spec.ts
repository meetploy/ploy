import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import {
	db,
	inArray,
	OrganizationPlan,
	sql,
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
const secondFreeDeploymentId = "rettest-deployment-free-second";
const freeDeploymentIds = [
	deploymentId(OrganizationPlan.FREE),
	secondFreeDeploymentId,
];
const allDeploymentIds = [...PLANS.map(deploymentId), secondFreeDeploymentId];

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
	await db.execute(
		sql`delete from request_log_correlation where request_id like 'req-ret-%'`,
	);
	// Orphaned logs left by other suites would add batches to the counts below.
	await db.execute(
		sql`delete from request_log r where not exists (select 1 from deployment d where d.id = r.deployment_id)`,
	);
	await db.execute(
		sql`delete from live_log l where not exists (select 1 from deployment d where d.id = l.deployment_id)`,
	);
	await db
		.delete(tables.requestLog)
		.where(inArray(tables.requestLog.deploymentId, allDeploymentIds));
	await db
		.delete(tables.liveLog)
		.where(inArray(tables.liveLog.deploymentId, allDeploymentIds));
	await db
		.delete(tables.analyticsVisitor)
		.where(inArray(tables.analyticsVisitor.deploymentId, allDeploymentIds));
	await db
		.delete(tables.analyticsBreakdown)
		.where(inArray(tables.analyticsBreakdown.deploymentId, allDeploymentIds));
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
		await db.insert(tables.deployment).values({
			id: secondFreeDeploymentId,
			projectId: projectId(OrganizationPlan.FREE),
			commitSha: "abc124",
			commitMessage: "test",
			branch: "second",
			sanitizedBranch: "second",
			url: "rettest-free-second.example.test",
		});
	});

	afterAll(async () => {
		await cleanup();
	});

	test("deletes request logs past each plan's retention window", async () => {
		await insertRequestLog("ret-free-old", OrganizationPlan.FREE, 5);
		await insertRequestLog("ret-free-recent", OrganizationPlan.FREE, 1);
		await insertRequestLog("ret-pro-mid", OrganizationPlan.PRO, 30);
		await insertRequestLog("ret-pro-old", OrganizationPlan.PRO, 120);
		await insertRequestLog("ret-ent-mid", OrganizationPlan.ENTERPRISE, 200);
		await insertRequestLog("ret-ent-old", OrganizationPlan.ENTERPRISE, 400);

		await processLogRetentionJob();

		const remaining = await db.query.requestLog.findMany({
			where: { deploymentId: { in: allDeploymentIds } },
			columns: { id: true },
		});

		expect(remaining.map((r) => r.id).sort()).toEqual([
			"ret-ent-mid",
			"ret-free-recent",
			"ret-pro-mid",
		]);
	});

	test("applies an organization's retention override", async () => {
		await db
			.update(tables.organization)
			.set({ logRetentionDays: 10 })
			.where(inArray(tables.organization.id, [orgId(OrganizationPlan.PRO)]));
		await db
			.update(tables.organization)
			.set({ logRetentionDays: 1000 })
			.where(
				inArray(tables.organization.id, [orgId(OrganizationPlan.ENTERPRISE)]),
			);
		await insertRequestLog("ret-override-pro-old", OrganizationPlan.PRO, 30);
		await insertRequestLog("ret-override-pro-new", OrganizationPlan.PRO, 5);
		await insertRequestLog(
			"ret-override-ent-kept",
			OrganizationPlan.ENTERPRISE,
			400,
		);
		await insertLiveLog("ret-override-pro-live", OrganizationPlan.PRO, 30);

		await processLogRetentionJob();

		const requestLogs = await db.query.requestLog.findMany({
			where: { deploymentId: { in: allDeploymentIds } },
			columns: { id: true },
		});
		expect(requestLogs.map((r) => r.id).sort()).toEqual([
			"ret-override-ent-kept",
			"ret-override-pro-new",
		]);
		const liveLogs = await db.query.liveLog.findMany({
			where: { deploymentId: { in: allDeploymentIds } },
			columns: { id: true },
		});
		expect(liveLogs).toEqual([]);
	});

	test("keeps the line numbers of a deployment until it is gone", async () => {
		const kept = deploymentId(OrganizationPlan.FREE);
		await db
			.insert(tables.liveLogSequence)
			.values([
				{ deploymentId: kept, last: 7 },
				{ deploymentId: "rettest-gone", last: 7 },
			])
			.onConflictDoNothing();
		await processLogRetentionJob();
		const rows = await db.query.liveLogSequence.findMany({
			where: { deploymentId: { in: [kept, "rettest-gone"] } },
		});
		expect(rows).toEqual([{ deploymentId: kept, last: 7, first: 0 }]);
		await db
			.delete(tables.liveLogSequence)
			.where(inArray(tables.liveLogSequence.deploymentId, [kept]));
	});

	test("deletes diagnostics correlation links with their request logs", async () => {
		await insertRequestLog("ret-corr-old", OrganizationPlan.FREE, 5);
		await insertRequestLog("ret-corr-recent", OrganizationPlan.FREE, 1);
		await db.execute(
			sql`update request_log set request_id = 'req-' || id where id in ('ret-corr-old', 'ret-corr-recent')`,
		);
		await db.insert(tables.requestLogCorrelation).values([
			{ requestId: "req-ret-corr-old", requestLogId: "ret-corr-old" },
			{ requestId: "req-ret-corr-recent", requestLogId: "ret-corr-recent" },
		]);

		await processLogRetentionJob();

		const links = await db.query.requestLogCorrelation.findMany({
			where: {
				requestId: { in: ["req-ret-corr-old", "req-ret-corr-recent"] },
			},
			columns: { requestId: true },
		});
		expect(links.map((link) => link.requestId)).toEqual([
			"req-ret-corr-recent",
		]);
	});

	test("expires live logs by creation time at each plan's cutoff", async () => {
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			await insertLiveLog("ret-live-free-old", OrganizationPlan.FREE, 5);
			await insertLiveLog("ret-live-free-boundary", OrganizationPlan.FREE, 3);
			await insertLiveLog("ret-live-pro-mid", OrganizationPlan.PRO, 30);
			await insertLiveLog("ret-live-pro-old", OrganizationPlan.PRO, 120);
			await insertLiveLog("ret-live-ent-mid", OrganizationPlan.ENTERPRISE, 200);
			await insertLiveLog("ret-live-ent-old", OrganizationPlan.ENTERPRISE, 400);
			await db.insert(tables.liveLog).values({
				id: "ret-live-old-event-new-creation",
				deploymentId: deploymentId(OrganizationPlan.FREE),
				requestUrl: "https://example.test/",
				message: {},
				createdAt: new Date(now),
				timestamp: new Date(now - 1000 * DAY_MS),
			});

			await processLogRetentionJob();
			await processLogRetentionJob();

			const remaining = await db.query.liveLog.findMany({
				where: { deploymentId: { in: allDeploymentIds } },
				columns: { id: true },
			});
			expect(remaining.map((row) => row.id).sort()).toEqual([
				"ret-live-ent-mid",
				"ret-live-free-boundary",
				"ret-live-old-event-new-creation",
				"ret-live-pro-mid",
			]);
		} finally {
			clock.mockRestore();
		}
	});

	test("bounds live-log cleanup and drains its backlog across runs", async () => {
		await db.execute(sql`
			INSERT INTO live_log (id, deployment_id, request_url, message, created_at)
			SELECT 'ret-live-batch-' || n, CASE WHEN n % 2 = 0 THEN ${deploymentId(OrganizationPlan.FREE)} ELSE ${secondFreeDeploymentId} END,
				'https://example.test/', '{}'::jsonb, now() - interval '5 days'
			FROM generate_series(1, 50005) AS n
		`);

		await processLogRetentionJob();
		const remaining = await db.query.liveLog.findMany({
			where: { deploymentId: { in: freeDeploymentIds } },
			columns: { id: true },
		});
		expect(remaining).toHaveLength(5);

		await processLogRetentionJob();
		const drained = await db.query.liveLog.findMany({
			where: { deploymentId: { in: freeDeploymentIds } },
			columns: { id: true },
		});
		expect(drained).toEqual([]);
	});

	test("cleans a small plan alongside a dominant retained live-log backlog", async () => {
		await db.execute(sql`
			INSERT INTO live_log (id, deployment_id, request_url, message, created_at)
			SELECT 'ret-live-skew-' || n, ${deploymentId(OrganizationPlan.ENTERPRISE)},
				'https://example.test/', '{}'::jsonb, now() - interval '300 days'
			FROM generate_series(1, 100000) AS n
		`);
		await insertLiveLog("ret-live-skew-free-old", OrganizationPlan.FREE, 5);
		await insertLiveLog("ret-live-skew-free-new", OrganizationPlan.FREE, 1);
		await insertLiveLog("ret-live-skew-pro-mid", OrganizationPlan.PRO, 30);
		await db.execute(sql`ANALYZE live_log`);

		await processLogRetentionJob();
		await processLogRetentionJob();

		const remaining = await db.query.liveLog.findMany({
			where: {
				deploymentId: {
					in: [
						deploymentId(OrganizationPlan.FREE),
						deploymentId(OrganizationPlan.PRO),
					],
				},
			},
			columns: { id: true },
		});
		expect(remaining.map((row) => row.id).sort()).toEqual([
			"ret-live-skew-free-new",
			"ret-live-skew-pro-mid",
		]);
		const retained = await db.query.liveLog.findMany({
			where: { deploymentId: deploymentId(OrganizationPlan.ENTERPRISE) },
			columns: { id: true },
		});
		expect(retained).toHaveLength(100000);
	});

	test("bounds live-log batches across deployments and drains subsequent batches", async () => {
		for (const id of freeDeploymentIds) {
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
		)) as number[];
		expect(results.filter((count) => count > 0)).toEqual([2000, 2000, 2]);
		const remaining = await db.query.liveLog.findMany({
			where: { deploymentId: { in: allDeploymentIds } },
			columns: { id: true },
		});
		expect(remaining).toEqual([]);
	});

	test("deletes only expired analytics buckets of a deployment", async () => {
		const hoursAgo = (hours: number) =>
			new Date(Math.floor(Date.now() / 3_600_000 - hours) * 3_600_000);
		const free = deploymentId(OrganizationPlan.FREE);
		const pro = deploymentId(OrganizationPlan.PRO);
		await db.insert(tables.analyticsVisitor).values([
			{ deploymentId: free, periodStart: hoursAgo(24 * 5), visitorHash: "a" },
			{ deploymentId: free, periodStart: hoursAgo(1), visitorHash: "a" },
			{ deploymentId: pro, periodStart: hoursAgo(24 * 30), visitorHash: "a" },
		]);
		await db.insert(tables.analyticsBreakdown).values([
			{
				deploymentId: free,
				periodStart: hoursAgo(24 * 5),
				dimension: "path",
				key: "/",
				count: 1,
			},
			{
				deploymentId: free,
				periodStart: hoursAgo(1),
				dimension: "path",
				key: "/",
				count: 2,
			},
		]);

		await processLogRetentionJob();

		const visitors = await db.query.analyticsVisitor.findMany({
			where: { deploymentId: { in: allDeploymentIds } },
		});
		expect(
			visitors.map((row) => [row.deploymentId, row.periodStart]).sort(),
		).toEqual(
			[
				[free, hoursAgo(1)],
				[pro, hoursAgo(24 * 30)],
			].sort(),
		);
		const breakdowns = await db.query.analyticsBreakdown.findMany({
			where: { deploymentId: { in: allDeploymentIds } },
			columns: { count: true },
		});
		expect(breakdowns).toEqual([{ count: 2 }]);
	});

	test("deletes logs of deployments that no longer exist", async () => {
		const purged = "rettest-deployment-purged";
		await insertRequestLog("ret-purged-ent", OrganizationPlan.ENTERPRISE, 1);
		await insertRequestLog("ret-purged-recent", OrganizationPlan.FREE, 0);
		await insertLiveLog("ret-purged-live", OrganizationPlan.ENTERPRISE, 1);
		await db.execute(
			sql`update request_log set deployment_id = ${purged}, request_id = 'req-' || id where id in ('ret-purged-ent', 'ret-purged-recent')`,
		);
		await db.execute(
			sql`update live_log set deployment_id = ${purged} where id = 'ret-purged-live'`,
		);
		await db
			.insert(tables.requestLogCorrelation)
			.values([
				{ requestId: "req-ret-purged-ent", requestLogId: "ret-purged-ent" },
			]);
		await insertRequestLog("ret-kept-ent", OrganizationPlan.ENTERPRISE, 1);

		await processLogRetentionJob();

		const requestLogs = await db.query.requestLog.findMany({
			where: { deploymentId: { in: [...allDeploymentIds, purged] } },
			columns: { id: true },
		});
		expect(requestLogs.map((row) => row.id)).toEqual(["ret-kept-ent"]);
		const liveLogs = await db.query.liveLog.findMany({
			where: { deploymentId: { eq: purged } },
			columns: { id: true },
		});
		expect(liveLogs).toEqual([]);
		const links = await db.query.requestLogCorrelation.findMany({
			where: { requestId: { eq: "req-ret-purged-ent" } },
			columns: { requestId: true },
		});
		expect(links).toEqual([]);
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
			where: { deploymentId: { in: allDeploymentIds } },
			columns: { id: true },
		});
		expect(remainingRequestLogs.map((r) => r.id)).toEqual([
			"ret-fail-free-old",
		]);

		const remainingLiveLogs = await db.query.liveLog.findMany({
			where: { deploymentId: { in: allDeploymentIds } },
			columns: { id: true },
		});
		expect(remainingLiveLogs).toEqual([]);
	});
});
