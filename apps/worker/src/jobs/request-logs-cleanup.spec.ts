import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { persistDiagnostic } from "@/diagnostics.js";
import { CLEANUP_STEPS } from "@/request-logs-cleanup/steps.js";

import {
	redisClient,
	REQUEST_LOG_DEAD_LETTER_STREAM,
	LIVE_LOG_DEAD_LETTER_STREAM,
	streamsRedisClient,
} from "@meetploy/cache";
import {
	closeDatabase,
	db,
	LiveLogKind,
	RequestLogs,
	sql,
	tables,
} from "@meetploy/db";

import { processRequestLogsCleanupJob } from "./request-logs-cleanup.js";

import type * as Cache from "@meetploy/cache";

// The job works on every project that is due.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const { oldestWaitingLogTime } = vi.hoisted(() => ({
	oldestWaitingLogTime: vi.fn(),
}));
// Other specs write to the same streams at the same time.
vi.mock("@meetploy/cache", async (importOriginal) => ({
	...(await importOriginal<typeof Cache>()),
	oldestWaitingLogTime,
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const startedAt = new Date(Date.now() - 10 * MINUTE);
/** Before the change, and no full hour. */
const early = new Date(Math.floor(startedAt.getTime() / HOUR) * HOUR - 754_321);
const earlyHour = new Date(Math.floor(early.getTime() / HOUR) * HOUR);
const organizationId = randomUUID();
const off = { projectId: randomUUID(), deploymentId: `a-${randomUUID()}` };
const other = { projectId: randomUUID(), deploymentId: `b-${randomUUID()}` };

const {
	analyticsBreakdown,
	analyticsCursor,
	analyticsRequestLink,
	analyticsVisitor,
	analyticsWebLink,
	liveLog,
	liveLogSequence,
	productAnalyticsAlias,
	productAnalyticsConfig,
	productAnalyticsDeletedEvent,
	productAnalyticsEvent,
	productAnalyticsPerson,
	projectAlertChannel,
	projectAlertUsage,
	projectAnalyticsHourly,
	projectErrorAlert,
	projectErrorIssue,
	projectRequestLogsCleanup,
	requestDiagnostic,
	requestDiagnosticEvent,
	requestLog,
	requestLogCorrelation,
	webAnalyticsEvent,
	webAnalyticsSession,
} = tables;

const cleaned = {
	analyticsBreakdown,
	analyticsRequestLink,
	analyticsVisitor,
	analyticsWebLink,
	liveLog,
	productAnalyticsAlias,
	productAnalyticsConfig,
	productAnalyticsDeletedEvent,
	productAnalyticsEvent,
	productAnalyticsPerson,
	projectAlertChannel,
	projectAlertUsage,
	projectAnalyticsHourly,
	projectErrorAlert,
	projectErrorIssue,
	requestDiagnostic,
	requestDiagnosticEvent,
	requestLog,
	requestLogCorrelation,
	webAnalyticsEvent,
	webAnalyticsSession,
};
type Rows = Record<keyof typeof cleaned, Record<string, unknown>[]>;

/** The rows of a project. Every fixture row names its project or deployment. */
async function rowsOf({ projectId, deploymentId }: typeof off): Promise<Rows> {
	const rows: Partial<Rows> = {};
	for (const [name, table] of Object.entries(cleaned)) {
		const result = await db.execute<{ row: Record<string, unknown> }>(
			sql`select to_jsonb(t) as row from ${table} t
				where t::text like ${`%${projectId}%`}
					or t::text like ${`%${deploymentId}%`} order by t::text`,
		);
		rows[name as keyof Rows] = result.rows.map(({ row }) => row);
	}
	return rows as Rows;
}

/** One of everything that is stored about requests. */
async function seed(
	{ projectId, deploymentId }: typeof off,
	at: Date,
	calledBy?: string,
): Promise<void> {
	const mark = `${projectId}-${at.getTime()}`;
	const times = { processedAt: at, billedAt: at };
	await db.insert(requestLog).values(
		["request", "called"].map((kind) => ({
			id: `${kind}-${mark}`,
			requestId: `${kind}-${mark}`,
			createdAt: at,
			timestamp: at,
			deploymentId,
			method: "GET",
			path: "/secret",
			url: "https://app.example.test/secret",
			headers: { "user-agent": "Browser" },
			clientIp: "192.0.2.1",
			visitorHash: `${kind}-visitor`,
			origin: `https://${kind}.example.test`,
			traceId: kind === "called" ? "trace-of-caller" : "trace",
			cpuTime: 5,
			callerDeploymentId: kind === "called" ? (calledBy ?? null) : null,
			...times,
		})),
	);
	await db
		.insert(requestLogCorrelation)
		.values({ requestId: `request-${mark}`, requestLogId: `request-${mark}` });
	await db.insert(liveLog).values([
		{
			id: `handler-${mark}`,
			createdAt: at,
			timestamp: new Date(at.getTime() - 2),
			deploymentId,
			requestUrl: "https://app.example.test/secret",
			message: {
				message: `[handler] Request failed ${JSON.stringify({ request_id: "secret-id", projectId })}`,
			},
			metadata: { source: "dispatcher" },
			traceId: "trace",
			...times,
		},
		{
			id: `line-${mark}`,
			createdAt: at,
			timestamp: at,
			deploymentId,
			requestUrl: "https://app.example.test/secret",
			message: [`line of ${projectId}`],
			metadata: {
				source: "worker",
				headers: { "user-agent": "Browser" },
				workflow: { workflowName: "flow", workflowExecutionId: "run" },
				workflowStep: { stepName: "one", workflowExecutionId: "run" },
			},
			traceId: "trace",
			...times,
		},
		{
			id: `ai-${mark}`,
			createdAt: at,
			timestamp: new Date(at.getTime() - 1),
			deploymentId,
			kind: LiveLogKind.AI,
			requestUrl: "/ai/chat",
			message: { payload: { type: "ai-request" }, projectId },
			metadata: { model: "m", requestId: "r", tenantId: "t", attribution: {} },
			...times,
		},
		{
			id: `called-line-${mark}`,
			createdAt: at,
			timestamp: new Date(at.getTime() - 3),
			deploymentId,
			requestUrl: "/called",
			message: [projectId],
			metadata: { source: "worker", headers: { "user-agent": "Browser" } },
			traceId: "trace-of-caller",
			...times,
		},
	]);
	await db.insert(requestDiagnostic).values({
		requestId: `request-${mark}`,
		timestamp: at,
		projectId,
		attribution: {} as never,
	});
	await db.insert(requestDiagnosticEvent).values({
		id: `event-${mark}`,
		requestId: `request-${mark}`,
		event: { path: "/secret" } as never,
	});
	const periodStart = new Date(Math.floor(at.getTime() / HOUR) * HOUR);
	await db.insert(projectAnalyticsHourly).values({
		id: `hourly-${mark}`,
		createdAt: at,
		updatedAt: at,
		processedAt: at,
		periodStart,
		projectId,
		deploymentId,
		totalRequests: 7,
		uniqueVisitors: 3,
	});
	await db.insert(analyticsVisitor).values(
		["request", "called"].map((kind) => ({
			deploymentId,
			periodStart,
			visitorHash: `${kind}-visitor`,
		})),
	);
	await db.insert(analyticsBreakdown).values([
		{ deploymentId, periodStart, dimension: "path", key: "/secret", count: 2 },
		...["request", "called"].map((kind) => ({
			deploymentId,
			periodStart,
			dimension: "origin",
			key: `https://${kind}.example.test`,
			count: 1,
		})),
	]);
}

async function seedAnalytics({ projectId, deploymentId }: typeof off) {
	const visit = {
		projectId,
		sessionId: "session",
		device: "phone",
		browser: "Browser",
		expiresAt: new Date(Date.now() + HOUR),
	};
	const { expiresAt } = visit;
	await db.insert(webAnalyticsEvent).values({
		...visit,
		eventId: "event",
		deploymentId,
		occurredAt: early,
		visitorHash: "visitor",
		path: "/secret",
	});
	await db.insert(webAnalyticsSession).values({
		...visit,
		startedAt: early,
		lastSeenAt: early,
		entryPath: "/secret",
		exitPath: "/secret",
	});
	await db
		.insert(productAnalyticsConfig)
		.values({ projectId, pseudonymSecret: "fixture" });
	const personId = `person-${projectId}`;
	await db.insert(productAnalyticsPerson).values({
		id: personId,
		projectId,
		distinctId: "somebody",
		assertion: "browser",
		lastSeenAt: early,
		expiresAt,
	});
	await db
		.insert(productAnalyticsAlias)
		.values({ projectId, anonymousHash: "hash", personId, expiresAt });
	await db.insert(productAnalyticsEvent).values({
		projectId,
		eventId: "event",
		name: "signup",
		version: 1,
		occurredAt: early,
		expiresAt,
		anonymousId: "anonymous",
		source: "browser",
		properties: {},
		dimensions: {},
	});
	await db
		.insert(productAnalyticsDeletedEvent)
		.values({ projectId, scope: "product", eventId: "gone", expiresAt });
	const link = { projectId, correlationHash: "hash", expiresAt };
	await db.insert(analyticsWebLink).values({ ...link, eventId: "event" });
	await db.insert(analyticsRequestLink).values({ ...link, requestId: "r" });
}

async function seedAlerts({ projectId, deploymentId }: typeof off) {
	const channelId = `channel-${projectId}`;
	await db.insert(projectAlertChannel).values({
		id: channelId,
		projectId,
		type: "email",
		config: {} as never,
		lastNotifiedAt: early,
	});
	await db
		.insert(projectAlertUsage)
		.values({ channelId, day: "2026-01-01", updatedAt: early });
	for (const status of ["sent", "pending"] as const) {
		const id = `issue-${status}-${projectId}`;
		await db.insert(projectErrorIssue).values({
			id,
			createdAt: early,
			projectId,
			fingerprint: status,
			value: "Something failed",
			mechanism: "uncaught",
			path: "/secret",
			traceId: "trace",
			deploymentId,
			firstSeenAt: early,
			lastSeenAt: early,
		});
		await db.insert(projectErrorAlert).values({
			id: `alert-${status}-${projectId}`,
			createdAt: early,
			updatedAt: early,
			projectId,
			issueId: id,
			channelId,
			status,
			nextAttemptAt: early,
			claimedAt: early,
			sentAt: early,
		});
	}
}

async function start(
	values: Partial<typeof projectRequestLogsCleanup.$inferInsert> = {},
): Promise<void> {
	await db.delete(projectRequestLogsCleanup);
	await db.insert(projectRequestLogsCleanup).values({
		projectId: off.projectId,
		startedAt,
		runAfter: startedAt,
		...values,
	});
}

const state = async () =>
	await db.query.projectRequestLogsCleanup.findFirst({
		where: { projectId: { eq: off.projectId } },
	});

/** Runs the job without waiting until it is due again. */
async function runUntilCompleted(limit = 100): Promise<void> {
	for (let run = 0; run < limit; run++) {
		await db.update(projectRequestLogsCleanup).set({ runAfter: startedAt });
		await processRequestLogsCleanupJob();
		if ((await state())?.completedAt) {
			return;
		}
	}
	throw new Error(`Not completed: ${JSON.stringify(await state())}`);
}

beforeEach(async () => {
	vi.restoreAllMocks();
	oldestWaitingLogTime.mockResolvedValue(null);
	for (const table of Object.values(cleaned)) {
		await db.execute(sql`truncate ${table} cascade`);
	}
	await db.execute(
		sql`truncate ${liveLogSequence}, ${analyticsCursor}, ${tables.project}, ${tables.deployment}, ${tables.organization} cascade`,
	);
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Fixture" });
	for (const { projectId, deploymentId } of [off, other]) {
		await db.insert(tables.project).values({
			id: projectId,
			name: projectId,
			organizationId,
			deploymentUrl: projectId,
			requestLogs:
				projectId === off.projectId ? RequestLogs.OFF : RequestLogs.FULL,
		});
		await db.insert(tables.deployment).values({
			id: deploymentId,
			projectId,
			commitSha: "0",
			branch: "main",
			sanitizedBranch: "main",
			url: deploymentId,
		});
	}
	await db.insert(analyticsCursor).values({
		name: "analytics-hourly",
		lastRequestLogAt: new Date(),
		lastLiveLogAt: new Date(),
	});
	await seed(off, early);
	await seed(other, early, off.deploymentId);
	for (const project of [off, other]) {
		await seedAnalytics(project);
		await seedAlerts(project);
	}
});

afterAll(async () => {
	await closeDatabase();
	await database.drop();
	await redisClient.quit();
	await streamsRedisClient.quit();
});

async function expectClean(rows: Rows): Promise<void> {
	for (const name of [
		"analyticsBreakdown",
		"analyticsRequestLink",
		"analyticsVisitor",
		"analyticsWebLink",
		"productAnalyticsAlias",
		"productAnalyticsDeletedEvent",
		"productAnalyticsEvent",
		"productAnalyticsPerson",
		"requestDiagnostic",
		"requestDiagnosticEvent",
		"requestLog",
		"requestLogCorrelation",
		"webAnalyticsEvent",
		"webAnalyticsSession",
	] as const) {
		expect(rows[name], name).toEqual([]);
	}
	const text = JSON.stringify(rows);
	for (const secret of ["/secret", "secret-id", "192.0.2", "Browser"]) {
		expect(text).not.toContain(secret);
	}
	// Ids with the time in them are gone as well.
	expect(text).not.toContain(String(early.getTime()));
	expect(text).not.toMatch(
		/"(trace|visitor|run)"|"(line|handler|ai|hourly|issue-sent|issue-pending|alert-sent|alert-pending)-[0-9a-f]{8}-/,
	);
	const orphans = await db.execute(
		sql`select 1 from ${requestLogCorrelation} c where not exists (
			select 1 from ${requestLog} r where r.id = c.request_log_id)`,
	);
	expect(orphans.rows).toEqual([]);
}

describe("the cleanup after request logs were turned off", () => {
	it("leaves nothing about a request, and other projects as they were", async () => {
		await db.insert(requestLog).values({
			id: `by-itself-${other.projectId}`,
			timestamp: early,
			deploymentId: other.deploymentId,
			callerDeploymentId: other.deploymentId,
			method: "GET",
			path: "/secret",
			url: "https://app.example.test/secret",
			headers: {},
			clientIp: "192.0.2.1",
			billedAt: early,
		});
		const before = await rowsOf(other);
		await start();
		await runUntilCompleted();
		const rows = await rowsOf(off);
		await expectClean(rows);

		const hour = earlyHour.toISOString().slice(0, 19);
		expect(rows.liveLog).toHaveLength(4);
		expect(rows.liveLog).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					message: [`line of ${off.projectId}`],
					metadata: {
						source: "worker",
						workflow: { workflowName: "flow" },
						workflowStep: { stepName: "one" },
					},
					request_url: "",
					trace_id: null,
					created_at: hour,
					timestamp: hour,
					billed_at: hour,
					processed_at: null,
					sequence: -1,
				}),
				expect.objectContaining({
					kind: "ai",
					metadata: { model: "m" },
					sequence: -2,
				}),
				expect.objectContaining({
					message: {
						message: `[handler] Request failed ${JSON.stringify({ projectId: off.projectId })}`,
					},
					sequence: -3,
				}),
			]),
		);
		expect(rows.projectAnalyticsHourly).toEqual([
			expect.objectContaining({
				created_at: hour,
				updated_at: hour,
				processed_at: hour,
				total_requests: 7,
				unique_visitors: 3,
			}),
		]);
		expect(rows.projectErrorIssue).toHaveLength(2);
		for (const issue of rows.projectErrorIssue) {
			expect(issue).toMatchObject({
				created_at: hour,
				first_seen_at: hour,
				last_seen_at: hour,
				path: null,
				trace_id: null,
				value: "Something failed",
			});
		}
		// Still the alert of its issue, so nobody is told twice.
		expect(
			rows.projectErrorAlert.map((alert) => alert.issue_id).sort(),
		).toEqual(rows.projectErrorIssue.map((issue) => issue.id).sort());
		for (const alert of rows.projectErrorAlert) {
			expect(alert).toMatchObject({
				created_at: hour,
				updated_at: hour,
				sent_at: hour,
				claimed_at: hour,
				next_attempt_at: hour,
			});
		}
		expect(rows.projectAlertChannel[0].last_notified_at).toBe(hour);
		expect(rows.projectAlertUsage[0].updated_at).toBe(hour);

		const after = await rowsOf(other);
		const called = after.requestLog.find(({ id }) =>
			String(id).startsWith("called"),
		);
		expect(called).toMatchObject({
			caller_deployment_id: null,
			client_ip: null,
			visitor_hash: null,
			origin: null,
			trace_id: null,
			headers: {},
			path: "/secret",
		});
		const line = after.liveLog.find(({ id }) =>
			String(id).startsWith("called"),
		);
		expect(line).toMatchObject({
			metadata: { source: "worker" },
			trace_id: null,
			request_url: "/called",
		});
		expect(after.analyticsVisitor.map((row) => row.visitor_hash)).toEqual([
			"request-visitor",
		]);
		expect(
			after.analyticsBreakdown
				.map(({ key, count }) => `${String(key)} ${String(count)}`)
				.sort(),
		).toEqual(["/secret 2", "direct 1", "https://request.example.test 1"]);
		const kept = ({
			requestLog: requests,
			liveLog: lines,
			analyticsVisitor: _visitors,
			analyticsBreakdown: _breakdowns,
			...rest
		}: Rows) => ({
			...rest,
			lines: [...requests, ...lines].filter(
				({ id }) => !String(id).startsWith("called"),
			),
		});
		expect(kept(after)).toEqual(kept(before));
		expect(await state()).toMatchObject({ step: null, lastError: null });
		expect((await state())?.rows).toBeGreaterThan(20);
	});

	it("waits for what is not stored, billed or added to the charts", async () => {
		await start();
		const isWaiting = async () => {
			await db.update(projectRequestLogsCleanup).set({ runAfter: startedAt });
			await processRequestLogsCleanupJob();
			const { step, completedAt, runAfter } = (await state())!;
			expect({ step, completedAt }).toEqual({
				step: "billing",
				completedAt: null,
			});
			expect(runAfter.getTime()).toBeGreaterThan(Date.now() + 50_000);
			expect(
				await db.query.requestLog.findMany({
					where: { deploymentId: { eq: off.deploymentId } },
				}),
			).toHaveLength(2);
		};
		oldestWaitingLogTime.mockResolvedValueOnce(early);
		await isWaiting();
		for (const table of [requestLog, liveLog]) {
			const own = sql`${table.deploymentId} = ${off.deploymentId}`;
			await db.update(table).set({ billedAt: null }).where(own);
			await isWaiting();
			await db.update(table).set({ billedAt: early }).where(own);
		}
		for (const cursor of ["lastRequestLogAt", "lastLiveLogAt"] as const) {
			await db.update(analyticsCursor).set({ [cursor]: startedAt });
			await db
				.update(cursor === "lastRequestLogAt" ? requestLog : liveLog)
				.set({ processedAt: new Date() })
				// Also one that the project sent to another.
				.where(
					cursor === "lastRequestLogAt"
						? sql`${requestLog.callerDeploymentId} = ${off.deploymentId}`
						: sql`true`,
				);
			await isWaiting();
			await db.update(analyticsCursor).set({ [cursor]: new Date() });
		}
		// A request of another project that came later is none of its business.
		oldestWaitingLogTime.mockResolvedValue(new Date());
		await db
			.update(requestLog)
			.set({ billedAt: null })
			.where(sql`${requestLog.deploymentId} = ${other.deploymentId}`);
		await runUntilCompleted();
		await expectClean(await rowsOf(off));
	});

	it("does not wait for the bill of what came after the change", async () => {
		// An app that writes all the time always has lines that are not billed.
		await db.insert(liveLogSequence).values({
			deploymentId: off.deploymentId,
			last: 1,
		});
		await db.insert(liveLog).values({
			id: randomUUID(),
			timestamp: earlyHour,
			createdAt: earlyHour,
			deploymentId: off.deploymentId,
			requestUrl: "",
			message: ["new"],
			sequence: 1,
		});
		await start();
		await runUntilCompleted();
		const rows = await rowsOf(off);
		await expectClean(rows);
		expect(
			rows.liveLog.filter(({ billed_at }) => billed_at === null),
		).toHaveLength(1);
	});

	it("never deletes or renames what is not billed", async () => {
		await db.update(requestLog).set({ billedAt: null });
		await db.update(liveLog).set({ billedAt: null });
		const ids = async () =>
			[
				...(await db.query.requestLog.findMany({ columns: { id: true } })),
				...(await db.query.liveLog.findMany({ columns: { id: true } })),
			]
				.map(({ id }) => id)
				.sort();
		const before = await ids();
		for (const step of CLEANUP_STEPS) {
			await step.run(
				{
					projectId: off.projectId,
					organizationId,
					settledAt: new Date(),
					before: null,
				},
				null,
			);
		}
		expect(await ids()).toEqual(before);
	});

	it("goes on wherever it was stopped", async () => {
		// Every step fails once after its work, before the state is saved.
		for (const step of CLEANUP_STEPS) {
			const { run } = step;
			vi.spyOn(step, "run").mockImplementationOnce(async (...args) => {
				await run(...args);
				throw new Error("The worker stopped");
			});
		}
		await start();
		await processRequestLogsCleanupJob();
		expect(await state()).toMatchObject({
			step: null,
			completedAt: null,
			lastError: "The last attempt failed. It is tried again.",
		});
		await runUntilCompleted();
		const rows = await rowsOf(off);
		await expectClean(rows);
		expect(rows.liveLog.map(({ sequence }) => sequence).sort()).toEqual([
			-1, -2, -3, -4,
		]);
		for (const step of CLEANUP_STEPS) {
			expect(vi.mocked(step.run).mock.calls.length, step.name).toBeGreaterThan(
				1,
			);
		}
		expect((await state())?.lastError).toBeNull();
	});

	it("works in batches and keeps the order of the lines", async () => {
		const count = 4500;
		await db.execute(sql`
			insert into live_log (id, deployment_id, request_url, message, created_at, "timestamp", processed_at, billed_at)
			select 'many-' || n, ${off.deploymentId}, '/secret', to_jsonb(n),
				t, t, t, t
			from generate_series(1, ${count}) n,
				-- Several lines at the same time, over two days.
				lateral (select ${early.toISOString()}::timestamp - interval '1 minute'
					- make_interval(secs => (${count} - n) / 3 * 100) as t) times`);
		await db.execute(sql`
			insert into request_log (id, deployment_id, method, path, url, headers, "timestamp", billed_at)
			select 'many-' || n, ${off.deploymentId}, 'GET', '/secret', '/secret', '{}', now(), now()
			from generate_series(1, ${count}) n`);
		const order = async (columns: ReturnType<typeof sql>) =>
			(
				await db.execute<{ message: unknown; timestamp: string }>(
					sql`select message, "timestamp"::text from live_log
						where deployment_id = ${off.deploymentId}
							and metadata->>'source' is distinct from 'dispatcher'
						order by "timestamp", ${columns}`,
				)
			).rows.map(({ message }) => message);
		const before = await order(sql`id`);
		await start();
		await runUntilCompleted();
		expect(await order(sql`sequence`)).toEqual(before);
		expect((await rowsOf(off)).requestLog).toEqual([]);
		const [{ rows }] = (
			await db.execute<{ rows: number }>(sql`
				select count(distinct sequence)::int as rows from live_log
				where deployment_id = ${off.deploymentId} and sequence < 0
					and "timestamp" = date_trunc('hour', "timestamp")`)
		).rows;
		expect(rows).toBe(count + 4);
	});

	it("numbers old lines below those that came after the change", async () => {
		await db.insert(liveLogSequence).values({
			deploymentId: off.deploymentId,
			last: 5,
		});
		await start();
		await runUntilCompleted();
		expect(await db.query.liveLogSequence.findMany()).toEqual([
			{ deploymentId: off.deploymentId, last: 5, first: -4 },
		]);
	});

	it("keeps what came after request logs were turned on again", async () => {
		const before = new Date(startedAt.getTime() + 5 * MINUTE);
		const late = new Date(before.getTime() + MINUTE + 1234);
		await db.execute(sql`truncate ${projectAnalyticsHourly}`);
		await db.insert(requestLog).values({
			id: "late",
			timestamp: late,
			deploymentId: off.deploymentId,
			method: "GET",
			path: "/late",
			url: "https://app.example.test/late",
			headers: {},
			// Not billed yet, and that does not hold up the rest.
			billedAt: null,
		});
		await db.insert(liveLog).values({
			id: "late",
			timestamp: late,
			deploymentId: off.deploymentId,
			requestUrl: "/late",
			message: ["late"],
		});
		await start({ before });
		await runUntilCompleted();
		const rows = await db.query.requestLog.findMany({
			where: { deploymentId: { eq: off.deploymentId } },
		});
		expect(rows.map(({ id }) => id)).toEqual(["late"]);
		expect(
			await db.query.liveLog.findFirst({ where: { id: { eq: "late" } } }),
		).toMatchObject({ requestUrl: "/late", timestamp: late, sequence: null });
	});

	it("does not finish for a setting that was changed in between", async () => {
		await start();
		const [step] = CLEANUP_STEPS;
		const { run } = step;
		const restarted = new Date();
		vi.spyOn(step, "run").mockImplementationOnce(async (...args) => {
			await start({ startedAt: restarted, runAfter: restarted });
			return await run(...args);
		});
		await processRequestLogsCleanupJob();
		expect(await state()).toMatchObject({
			startedAt: restarted,
			step: null,
			completedAt: null,
		});
	});

	it("does not touch an alert that is being sent", async () => {
		await db.update(projectErrorAlert).set({
			status: "sending",
			claimedAt: new Date(),
		});
		await start();
		await processRequestLogsCleanupJob();
		expect(await state()).toMatchObject({ step: "alerts", completedAt: null });
		expect((await rowsOf(off)).projectErrorAlert[0].id).toMatch(/^alert-/);
		// The worker that sent it is gone.
		await db.update(projectErrorAlert).set({
			claimedAt: new Date(Date.now() - 2 * HOUR),
		});
		await runUntilCompleted();
		expect((await rowsOf(off)).projectErrorAlert[0].id).not.toMatch(/^alert-/);
	});

	it("deletes entries that could not be stored", async () => {
		const add = async (stream: string, deploymentId: string) =>
			await streamsRedisClient.xadd(
				stream,
				"*",
				"data",
				JSON.stringify({ deploymentId, url: "/secret" }),
			);
		const has = async (stream: string, id: string | null) =>
			(await streamsRedisClient.xrange(stream, id!, id!)).length === 1;
		for (const stream of [
			REQUEST_LOG_DEAD_LETTER_STREAM,
			LIVE_LOG_DEAD_LETTER_STREAM,
		]) {
			await start();
			const own = await add(stream, off.deploymentId);
			const foreign = await add(stream, other.deploymentId);
			await runUntilCompleted();
			expect(await has(stream, own)).toBe(false);
			expect(await has(stream, foreign)).toBe(true);
			await streamsRedisClient.xdel(stream, foreign!);
		}
	});

	it("stores no diagnostics that are delivered later", async () => {
		const deliver = async (
			{ projectId, deploymentId }: typeof off,
			requestId: string,
		) => {
			for (const kind of ["edge_complete", "scope"]) {
				await persistDiagnostic({
					eventId: randomUUID(),
					requestId,
					kind,
					service: "handler",
					timestamp: early.toISOString(),
					organizationId,
					projectId,
					deploymentId,
				} as never);
			}
			return await db.query.requestDiagnosticEvent.findMany({
				where: { requestId: { eq: requestId } },
			});
		};
		expect(await deliver(off, "late-off")).toEqual([]);
		expect(await deliver(other, "late-full")).toHaveLength(2);
		expect(
			(await db.query.requestDiagnostic.findMany())
				.map(({ requestId }) => requestId)
				.filter((id) => id.startsWith("late")),
		).toEqual(["late-full"]);
	});
});
