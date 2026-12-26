import { randomUUID } from "node:crypto";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { processAnalyticsAggregationJob } from "@/jobs/analytics-aggregator.js";
import { processLogBillingBatch } from "@/services/billing-processor.js";

import {
	ANONYMOUS_LIVE_LOG_DEAD_LETTER_STREAM,
	ANONYMOUS_LIVE_LOG_STREAM,
	claimPendingLiveLogEntries,
	consumeLiveLogEntries,
	getPendingLiveLogCount,
	initLiveLogStreamConsumerGroup,
	LIVE_LOG_DEAD_LETTER_STREAM,
	LIVE_LOG_STREAM,
	MAX_LOG_RETRY_COUNT,
	publishLiveLogEntry,
	redisClient,
} from "@meetploy/cache";
import {
	closeDatabase,
	db,
	LiveLogLevel,
	RequestLogs,
	sql,
	tables,
} from "@meetploy/db";
import { fullHour } from "@meetploy/shared";
import { insertAnonymousLiveLogs, recordProjectFailure } from "@meetploy/tools";

import { processLiveLogQueue } from "./live-log-queue-processor.js";

// Billing and aggregation work on everything they find.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const HOUR = new Date("2026-03-01T10:00:00.000Z");

interface Target {
	organizationId: string;
	projectId: string;
	deploymentId: string;
}

async function seed(name: string, requestLogs: RequestLogs): Promise<Target> {
	const target = {
		organizationId: `line-org-${name}`,
		projectId: `line-project-${name}`,
		deploymentId: `line-deployment-${name}`,
	};
	await db.insert(tables.organization).values({
		id: target.organizationId,
		name,
		credits: "1000",
		updatedAt: HOUR,
	});
	await db.insert(tables.project).values({
		id: target.projectId,
		name: target.projectId,
		organizationId: target.organizationId,
		deploymentUrl: target.projectId,
		latestDeploymentId: target.deploymentId,
		requestLogs,
	});
	await db.insert(tables.deployment).values({
		id: target.deploymentId,
		projectId: target.projectId,
		commitSha: "abc123",
		commitMessage: "test",
		branch: "main",
		sanitizedBranch: "main",
		url: target.projectId,
	});
	return target;
}

/** What the internal API queues for a console line. */
async function log(
	{ deploymentId }: Target,
	message: string,
	{ anonymous, id = randomUUID() }: { anonymous: boolean; id?: string },
	level = LiveLogLevel.LOG,
): Promise<void> {
	const time = anonymous ? HOUR : new Date(HOUR.getTime() + 754_321);
	await publishLiveLogEntry({
		id,
		createdAt: time.toISOString(),
		deploymentId,
		requestUrl: anonymous ? "" : "https://app.example.test/account?id=7",
		level,
		message: { message },
		timestamp: time.toISOString(),
		traceId: anonymous ? undefined : "trace-of-the-request",
		anonymous: anonymous || undefined,
	});
}

async function lines({ deploymentId }: Target) {
	return await db.query.liveLog.findMany({
		where: { deploymentId },
		orderBy: { timestamp: "asc", sequence: "asc" },
	});
}

/** Every time finer than the full hour in a stored row. */
function exactTimes(rows: object[]): string[] {
	const times = JSON.stringify(rows).match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g) ?? [];
	expect(times.length).toBeGreaterThan(0);
	return times.filter((time) => Date.parse(time) % 3_600_000 !== 0);
}

async function errorBuckets({ deploymentId }: Target) {
	return await db.query.projectAnalyticsHourly.findMany({
		where: { deploymentId },
	});
}

async function spent({ organizationId }: Target) {
	const row = await db.query.organization.findFirst({
		where: { id: organizationId },
	});
	return { credits: row?.credits, updatedAt: row?.updatedAt };
}

const messageOf = (row: { message: unknown }) =>
	(row.message as { message: string }).message;

let off: Target;
let full: Target;

beforeAll(async () => {
	off = await seed("off", RequestLogs.OFF);
	full = await seed("full", RequestLogs.FULL);
});

const STREAMS = [
	LIVE_LOG_STREAM,
	LIVE_LOG_DEAD_LETTER_STREAM,
	ANONYMOUS_LIVE_LOG_STREAM,
	ANONYMOUS_LIVE_LOG_DEAD_LETTER_STREAM,
];

beforeEach(async () => {
	await redisClient.del(...STREAMS);
	await initLiveLogStreamConsumerGroup();
	await db.delete(tables.liveLog);
	await db.delete(tables.projectAnalyticsHourly);
	await db.delete(tables.analyticsCursor);
});

afterAll(async () => {
	await redisClient.del(...STREAMS);
	await closeDatabase();
	await database.drop();
});

describe("console lines of a project with request logs off", () => {
	test("keep their order without any time finer than the hour", async () => {
		const messages = Array.from({ length: 30 }, (_, index) => `line ${index}`);
		for (const message of messages) {
			await log(off, message, { anonymous: true });
		}
		await processLiveLogQueue();
		await log(off, "line of the next batch", { anonymous: true });
		await processLiveLogQueue();

		const rows = await lines(off);
		expect(rows.map(messageOf)).toEqual([
			...messages,
			"line of the next batch",
		]);
		expect(new Set(rows.map((row) => row.sequence)).size).toBe(31);
		expect(exactTimes(rows)).toEqual([]);
		for (const row of rows) {
			expect(row).toMatchObject({
				requestUrl: "",
				traceId: null,
				processedAt: null,
				timestamp: HOUR,
			});
		}
	});

	test("are stored once if a batch is repeated", async () => {
		const id = randomUUID();
		for (let delivery = 0; delivery < 2; delivery++) {
			await log(off, "again", { anonymous: true, id }, LiveLogLevel.ERROR);
			await processLiveLogQueue();
		}
		expect(await lines(off)).toHaveLength(1);
		expect((await errorBuckets(off)).map((row) => row.errors)).toEqual([1]);
	});

	test("count errors like the ones of other projects", async () => {
		await db.insert(tables.analyticsCursor).values({
			name: "analytics-hourly",
			lastRequestLogAt: new Date(0),
			lastLiveLogAt: new Date(0),
		});
		for (const target of [off, full]) {
			const anonymous = target === off;
			await log(target, "one", { anonymous }, LiveLogLevel.ERROR);
			await log(target, "two", { anonymous }, LiveLogLevel.ERROR);
			await log(target, "fine", { anonymous });
		}
		await processLiveLogQueue();
		await db.execute(
			sql`update live_log set processed_at = processed_at - interval '1 hour'`,
		);
		await processAnalyticsAggregationJob();
		await processAnalyticsAggregationJob();

		const [ofOff, ...rest] = await errorBuckets(off);
		const [ofFull] = await errorBuckets(full);
		expect(rest).toEqual([]);
		for (const bucket of [ofOff, ofFull]) {
			expect(bucket).toMatchObject({
				periodStart: HOUR,
				errors: 2,
				liveLogErrors: 2,
				requestErrors: 0,
			});
			expect(bucket?.processedAt).not.toBeNull();
		}
		expect(exactTimes([ofOff])).toEqual([]);

		await log(off, "three", { anonymous: true }, LiveLogLevel.ERROR);
		await processLiveLogQueue();
		const buckets = await errorBuckets(off);
		expect(buckets.map((row) => row.errors)).toEqual([3]);
		expect(exactTimes(buckets)).toEqual([]);
	});

	test("cost the same and leave no exact time in the bill", async () => {
		const before = { off: await spent(off), full: await spent(full) };
		expect(before.off.credits).toBe(before.full.credits);
		for (const target of [off, full]) {
			for (let index = 0; index < 3; index++) {
				await log(target, "line", { anonymous: target === off });
			}
		}
		await processLiveLogQueue();
		await processLogBillingBatch(1000);
		await processLogBillingBatch(1000);

		const after = { off: await spent(off), full: await spent(full) };
		expect(after.off.credits).not.toBe(before.off.credits);
		expect(after.off.credits).toBe(after.full.credits);
		expect(after.off.updatedAt).toEqual(before.off.updatedAt);
		expect(after.full.updatedAt).not.toEqual(before.full.updatedAt);
		const rows = await lines(off);
		expect(rows.every((row) => row.billedAt !== null)).toBe(true);
		expect(exactTimes(rows)).toEqual([]);
	});

	test("are numbered in the order they become visible", async () => {
		const entry = (message: string) => ({
			deploymentId: off.deploymentId,
			message: { message },
			timestamp: HOUR,
		});
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		let reached = () => {};
		const stored = new Promise<void>((resolve) => (reached = resolve));
		const first = db.transaction(async (tx) => {
			await insertAnonymousLiveLogs(tx, [entry("first")]);
			reached();
			await held;
		});
		await stored;
		let secondDone = false;
		const second = db
			.transaction((tx) => insertAnonymousLiveLogs(tx, [entry("second")]))
			.then(() => (secondDone = true));
		await new Promise((resolve) => setTimeout(resolve, 200));
		// Visible before "first", it could make a reader skip that one.
		expect(secondDone).toBe(false);
		release();
		await Promise.all([first, second]);
		expect((await lines(off)).map(messageOf)).toEqual(["first", "second"]);
	});
});

describe("the queue of console lines", () => {
	/** The entries of a stream and every id Redis still knows of it. */
	async function known(stream: string) {
		const info = (await redisClient.xinfo("STREAM", stream)) as unknown[];
		const groups = (await redisClient.xinfo("GROUPS", stream)) as unknown[];
		return JSON.stringify([
			info,
			groups,
			await redisClient.xrange(stream, "-", "+"),
		]);
	}

	/** Runs of digits that are a time of today in milliseconds. */
	const milliseconds = (text: string) =>
		(text.match(/\d{13}/g) ?? []).filter(
			(value) => Math.abs(Number(value) - Date.now()) < 86_400_000,
		);

	test("has no time in the ids of lines with request logs off", async () => {
		await log(off, "first", { anonymous: true });
		await log(full, "named", { anonymous: false });
		await log(off, "second", { anonymous: true });

		expect(milliseconds(await known(ANONYMOUS_LIVE_LOG_STREAM))).toEqual([]);
		expect(await known(LIVE_LOG_STREAM)).not.toContain(off.deploymentId);
		expect(milliseconds(await known(LIVE_LOG_STREAM))).not.toEqual([]);

		await processLiveLogQueue();
		expect((await lines(off)).map(messageOf)).toEqual(["first", "second"]);
		expect((await lines(full)).map(messageOf)).toEqual(["named"]);
		expect(await getPendingLiveLogCount()).toBe(0);
		for (const stream of STREAMS) {
			expect(await redisClient.xlen(stream)).toBe(0);
		}
		// The number goes on, so a new line is not taken for an old one.
		await log(off, "third", { anonymous: true });
		await processLiveLogQueue();
		expect((await lines(off)).map(messageOf)).toEqual([
			"first",
			"second",
			"third",
		]);
		expect(milliseconds(await known(ANONYMOUS_LIVE_LOG_STREAM))).toEqual([]);
	});

	test("hands on what a stopped worker had taken", async () => {
		await log(off, "taken", { anonymous: true });
		await log(off, "still held", { anonymous: true });
		await log(full, "taken too", { anonymous: false });
		await consumeLiveLogEntries();
		expect(await getPendingLiveLogCount()).toBe(3);

		for (const [stream, id] of [
			[ANONYMOUS_LIVE_LOG_STREAM, "0-1"],
			[
				LIVE_LOG_STREAM,
				(await redisClient.xrange(LIVE_LOG_STREAM, "-", "+"))[0][0],
			],
		]) {
			await redisClient.xclaim(
				stream,
				"live_log_processors",
				"stopped",
				0,
				id,
				"IDLE",
				3_600_000,
			);
		}
		const claimed = await claimPendingLiveLogEntries();
		expect(claimed.map((entry) => entry.message)).toEqual([
			{ message: "taken too" },
			{ message: "taken" },
		]);
	});

	test("leaves no time behind for a line that can never be stored", async () => {
		await log(off, "lost", { anonymous: true });
		await consumeLiveLogEntries();
		await redisClient.xclaim(
			ANONYMOUS_LIVE_LOG_STREAM,
			"live_log_processors",
			"stopped",
			0,
			"0-1",
			"RETRYCOUNT",
			MAX_LOG_RETRY_COUNT + 1,
		);
		expect(await claimPendingLiveLogEntries()).toEqual([]);

		expect(await getPendingLiveLogCount()).toBe(0);
		expect(await redisClient.xlen(LIVE_LOG_DEAD_LETTER_STREAM)).toBe(0);
		const kept = await redisClient.xrange(
			ANONYMOUS_LIVE_LOG_DEAD_LETTER_STREAM,
			"-",
			"+",
		);
		expect(kept).toHaveLength(1);
		expect(JSON.stringify(kept)).toContain("lost");
		expect(milliseconds(JSON.stringify(kept))).toEqual([]);
		const times = JSON.stringify(kept).match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g) ?? [];
		expect(new Set(times)).toEqual(new Set([HOUR.toISOString()]));
	});
});

describe("a failure Ploy logs for a project", () => {
	const fail = async (target: Target) => {
		await recordProjectFailure({
			projectId: target.projectId,
			source: "cron",
			type: "CronExecutionError",
			subject: "NIGHTLY",
			summary: "Cron NIGHTLY failed",
			error: "HTTP 500",
			requestUrl: "/_ploy/cron/NIGHTLY",
			traceId: "run-id",
			metadata: { cronBindingId: "binding" },
			runMetadata: { cronExecutionId: "run-id" },
		});
		const rows = await lines(target);
		expect(rows).toHaveLength(1);
		return rows[0];
	};

	test("names neither the run nor the time with request logs off", async () => {
		const row = await fail(off);
		expect(messageOf(row)).toBe(
			"CronExecutionError: Cron NIGHTLY failed: HTTP 500",
		);
		expect(row.metadata).toMatchObject({ cronBindingId: "binding" });
		expect(JSON.stringify(row)).not.toContain("run-id");
		expect(row.requestUrl).toBe("");
		expect(row.id).toMatch(/^[\da-f]{8}-/);
		expect(exactTimes([row])).toEqual([]);
		expect(row.timestamp).toEqual(fullHour(Date.now()));
		expect((await errorBuckets(off)).map((bucket) => bucket.errors)).toEqual([
			1,
		]);
		// Never billed, like with request logs full.
		expect(row.billedAt).not.toBeNull();
	});

	test("is stored as before with request logs full", async () => {
		const row = await fail(full);
		expect(row).toMatchObject({
			requestUrl: "/_ploy/cron/NIGHTLY",
			traceId: "run-id",
			sequence: null,
			metadata: { cronBindingId: "binding", cronExecutionId: "run-id" },
		});
		expect(row.processedAt).toEqual(row.timestamp);
		expect(row.billedAt).toEqual(row.timestamp);
	});
});
