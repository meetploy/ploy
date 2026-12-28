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
	await db.execute(
		sql`delete from live_log where deployment_id like 'rettest-many-%'`,
	);
	await db
		.delete(tables.dbUsageLog)
		.where(inArray(tables.dbUsageLog.organizationId, PLANS.map(orgId)));
	await db
		.delete(tables.deployment)
		.where(inArray(tables.deployment.projectId, PLANS.map(projectId)));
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
		expect(results.filter((count) => count > 0)).toEqual([
			...Array.from({ length: 8 }, () => 500),
			2,
		]);
		const remaining = await db.query.liveLog.findMany({
			where: { deploymentId: { in: allDeploymentIds } },
			columns: { id: true },
		});
		expect(remaining).toEqual([]);
	});

	test("no statement looks at every deployment of a plan", async () => {
		const project = projectId(OrganizationPlan.FREE);
		await db.execute(sql`
			insert into deployment (id, created_at, updated_at, project_id, commit_sha, commit_message, branch, sanitized_branch, url)
			select 'rettest-many-' || lpad(n::text, 4, '0'), now(), now(), ${project}, 'abc', 'test', 'main', 'main', 'rettest-many.example.test'
			from generate_series(1, 1200) as n`);
		// The first, one in the middle and the last page each have one to delete.
		await db.execute(sql`
			insert into live_log (id, deployment_id, request_url, message, created_at)
			select 'ret-many-' || n, 'rettest-many-' || lpad(n::text, 4, '0'), 'https://example.test/', '{}'::jsonb, now() - interval '5 days'
			from unnest(array[1, 700, 1200]) as n`);
		const actual = await vi.importActual<typeof MeetployDb>("@meetploy/db");
		const probes: number[] = [];
		vi.mocked(withStatementTimeout).mockImplementation((timeoutMs, fn) =>
			actual.withStatementTimeout(timeoutMs, async (tx) => {
				// Counts what the connection has not reported yet, so it is not
				// zero at the start of a transaction.
				const scans = async () => {
					const { rows } = await tx.execute<{ count: number }>(sql`
						select sum(pg_stat_get_xact_numscans(oid))::int as count from pg_class
						where oid in (
							select 'live_log'::regclass
							union all select indexrelid from pg_index where indrelid = 'live_log'::regclass
						)`);
					return rows[0].count;
				};
				const before = await scans();
				const result = await fn(tx);
				probes.push((await scans()) - before);
				return result;
			}),
		);
		try {
			await processLogRetentionJob();
		} finally {
			vi.mocked(withStatementTimeout).mockImplementation(
				actual.withStatementTimeout,
			);
		}

		// One probe for each of 500 deployments, and the lookup of the rows found.
		expect(Math.max(...probes)).toBeGreaterThanOrEqual(500);
		expect(Math.max(...probes)).toBeLessThan(600);
		expect(
			await db.query.liveLog.findMany({
				where: { id: { like: "ret-many-%" } },
				columns: { id: true },
			}),
		).toEqual([]);
	});

	test("a run that breaks off is continued by the next one", async () => {
		await db.execute(sql`
			insert into live_log (id, deployment_id, request_url, message, created_at)
			select 'ret-broken-' || n, ${deploymentId(OrganizationPlan.FREE)}, 'https://example.test/', '{}'::jsonb, now() - interval '5 days'
			from generate_series(1, 1200) as n`);
		const left = async () =>
			(
				await db.query.liveLog.findMany({
					where: { id: { like: "ret-broken-%" } },
					columns: { id: true },
				})
			).length;
		const actual = await vi.importActual<typeof MeetployDb>("@meetploy/db");
		let batches = 0;
		vi.mocked(withStatementTimeout).mockImplementation(
			async (timeoutMs, fn) => {
				if (batches === 2) {
					throw new Error("Connection terminated unexpectedly");
				}
				const result = await actual.withStatementTimeout(timeoutMs, fn);
				batches += result === 500 ? 1 : 0;
				return result;
			},
		);
		try {
			await expect(processLogRetentionJob()).rejects.toThrow("live_log");
		} finally {
			vi.mocked(withStatementTimeout).mockImplementation(
				actual.withStatementTimeout,
			);
		}
		expect(await left()).toBe(200);

		await processLogRetentionJob();
		expect(await left()).toBe(0);
	});

	test("deletes orphaned logs of more deployments than one page", async () => {
		await db.execute(sql`
			insert into live_log (id, deployment_id, request_url, message, created_at)
			select 'ret-orphan-' || n, 'rettest-gone-' || n, 'https://example.test/', '{}'::jsonb, now()
			from generate_series(1, 1100) as n`);
		await insertLiveLog("ret-orphan-kept", OrganizationPlan.ENTERPRISE, 1);

		await processLogRetentionJob();

		const remaining = await db.query.liveLog.findMany({
			where: { id: { like: "ret-orphan-%" } },
			columns: { id: true },
		});
		expect(remaining).toEqual([{ id: "ret-orphan-kept" }]);
	});

	test("expires database usage and received email by organization", async () => {
		const organizationId = orgId(OrganizationPlan.FREE);
		const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);
		const usage = (id: string, days: number, billed: boolean) => ({
			id: `ret-usage-${id}`,
			organizationId,
			databaseId: "db",
			createdAt: daysAgo(days),
			billedAt: billed ? new Date() : null,
			insightsProcessedAt: new Date(),
		});
		await db
			.insert(tables.dbUsageLog)
			.values([
				usage("old", 5, true),
				usage("unbilled", 5, false),
				usage("recent", 1, true),
			]);
		await db.insert(tables.emailInbound).values(
			[40, 20, 1].map((days) => ({
				id: `ret-mail-${days}`,
				organizationId,
				sesMessageId: `ret-mail-${days}`,
				recipient: "in@example.test",
				envelopeFrom: "out@example.test",
				s3Key: "key",
				createdAt: daysAgo(days),
			})),
		);

		await processLogRetentionJob();

		const usageLeft = await db.query.dbUsageLog.findMany({
			where: { organizationId },
			columns: { id: true },
			orderBy: { id: "asc" },
		});
		expect(usageLeft.map((row) => row.id)).toEqual([
			"ret-usage-recent",
			"ret-usage-unbilled",
		]);
		expect(
			await db.query.emailInbound.findMany({
				where: { organizationId },
				columns: { id: true, s3Key: true },
				orderBy: { createdAt: "asc" },
			}),
		).toEqual([
			{ id: "ret-mail-20", s3Key: null },
			{ id: "ret-mail-1", s3Key: "key" },
		]);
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
