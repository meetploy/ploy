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

import { processBillingJob } from "@/jobs/billing.js";
import { processInsightsAggregationJob } from "@/jobs/insights-aggregator.js";

import {
	ANONYMOUS_DB_USAGE_LOG_DEAD_LETTER_STREAM,
	ANONYMOUS_DB_USAGE_LOG_STREAM,
	claimPendingDbUsageLogEntries,
	consumeDbUsageLogEntries,
	DB_USAGE_LOG_CONSUMER_GROUP,
	DB_USAGE_LOG_CONSUMER_NAME,
	DB_USAGE_LOG_DEAD_LETTER_STREAM,
	DB_USAGE_LOG_STREAM,
	getPendingDbUsageLogCount,
	initDbUsageLogStreamConsumerGroup,
	MAX_LOG_RETRY_COUNT,
	publishDbUsageLogEntry,
	redisClient,
} from "@meetploy/cache";
import {
	closeDatabase,
	db,
	RequestLogs,
	tables,
	withStatementTimeout,
} from "@meetploy/db";
import { exactColumns } from "@meetploy/db/testing/exact-columns";
import { logger } from "@meetploy/logger";
import { dbUsagePrice, fullHour } from "@meetploy/shared";

import {
	processDbUsageLogQueue,
	startDbUsageLogQueueProcessor,
	stopDbUsageLogQueueProcessor,
} from "./db-usage-log-queue-processor.js";

import type * as Db from "@meetploy/db";

// Billing and query insights work on everything they find.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});
vi.mock("@meetploy/db", async (importOriginal) => {
	const original = await importOriginal<typeof Db>();
	return {
		...original,
		withStatementTimeout: vi.fn(original.withStatementTimeout),
	};
});

const HOUR = 3_600_000;
const STREAMS = [
	DB_USAGE_LOG_STREAM,
	DB_USAGE_LOG_DEAD_LETTER_STREAM,
	ANONYMOUS_DB_USAGE_LOG_STREAM,
	ANONYMOUS_DB_USAGE_LOG_DEAD_LETTER_STREAM,
];

interface Target {
	organizationId: string;
	databaseId: string;
	anonymous: boolean;
}

let off: Target;
let full: Target;
/** A database that a project with request logs off uses as well. */
let shared: Target;

async function seed(name: string, logs: RequestLogs[]): Promise<Target> {
	const organizationId = `usage-org-${name}`;
	const databaseId = `usage-db-${name}`;
	await db.insert(tables.organization).values({
		id: organizationId,
		name,
		credits: "1000",
		updatedAt: new Date("2026-03-01T10:00:00Z"),
	});
	await db
		.insert(tables.database)
		.values({ id: databaseId, name: databaseId, organizationId });
	for (const [index, requestLogs] of logs.entries()) {
		const projectId = `usage-project-${name}-${String(index)}`;
		await db.insert(tables.project).values({
			id: projectId,
			name: projectId,
			organizationId,
			deploymentUrl: projectId,
			requestLogs,
		});
		await db
			.insert(tables.projectDatabaseBinding)
			.values({ projectId, databaseId, bindingName: "DB" });
	}
	return { organizationId, databaseId, anonymous: false };
}

/** What the database service queues for a call. */
async function call(
	target: Target,
	{ id = randomUUID(), queryText = "SELECT * FROM users" } = {},
) {
	const now = new Date();
	await publishDbUsageLogEntry({
		id,
		createdAt: (target.anonymous ? fullHour(now) : now).toISOString(),
		organizationId: target.organizationId,
		databaseId: target.databaseId,
		rowsRead: 2_000,
		rowsWritten: 3,
		price: dbUsagePrice(2_000, 3),
		metadata: {
			method: "prepare",
			queryType: "SELECT",
			queryHash: "hash",
			queryText,
			durationMs: 2,
			queryPlan: "SCAN users",
		},
		...(target.anonymous ? { anonymous: true } : {}),
	});
}

const usage = async ({ databaseId }: Target) =>
	await db.query.dbUsageLog.findMany({ where: { databaseId } });
const insights = async ({ databaseId }: Target) =>
	await db.query.queryInsightsAggregate.findMany({ where: { databaseId } });
const samples = async ({ databaseId }: Target) =>
	await db.query.queryPlanSample.findMany({ where: { databaseId } });

async function account({ organizationId }: Target) {
	return await db.query.organization.findFirst({
		where: { id: organizationId },
		columns: { credits: true, updatedAt: true },
	});
}

/** The entries of a stream and every id Redis still knows of it. */
async function known(stream: string): Promise<string> {
	return JSON.stringify([
		await redisClient.xinfo("STREAM", stream),
		await redisClient.xrange(stream, "-", "+"),
	]);
}

/** Times of today in milliseconds or as text, finer than the hour. */
const exactTimes = (text: string) =>
	[
		...(text.match(/\d{13}/g) ?? []).map(Number),
		...(text.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g) ?? []).map(Date.parse),
	].filter(
		(time) => Math.abs(time - Date.now()) < 86_400_000 && time % HOUR !== 0,
	);

/** As if a worker that stopped had taken the entry, maybe not as the first. */
async function abandon(stream: string, deliveries = 1) {
	const [message] = await redisClient.xrange(stream, "-", "+");
	await redisClient.xclaim(
		stream,
		DB_USAGE_LOG_CONSUMER_GROUP,
		DB_USAGE_LOG_CONSUMER_NAME,
		0,
		message[0],
		"IDLE",
		HOUR,
		"RETRYCOUNT",
		deliveries,
	);
}
const giveUp = async (stream: string) =>
	await abandon(stream, MAX_LOG_RETRY_COUNT + 1);

beforeAll(async () => {
	off = { ...(await seed("off", [RequestLogs.OFF])), anonymous: true };
	full = await seed("full", [RequestLogs.FULL]);
	shared = await seed("shared", [RequestLogs.FULL, RequestLogs.OFF]);
});

beforeEach(async () => {
	vi.restoreAllMocks();
	await redisClient.del(...STREAMS);
	await initDbUsageLogStreamConsumerGroup();
	await db.delete(tables.dbUsageLog);
	await db.delete(tables.queryInsightsAggregate);
	await db.delete(tables.queryPlanSample);
	await db.update(tables.organization).set({
		credits: "1000",
		updatedAt: new Date("2026-03-01T10:00:00Z"),
	});
});

afterAll(async () => {
	await redisClient.del(...STREAMS);
	await closeDatabase();
	await database.drop();
});

describe("database usage with request logs off", () => {
	test.each(["off", "shared"])(
		"leaves no exact time in any row (%s)",
		async (name) => {
			const target = name === "off" ? off : shared;
			await call(target);
			await call(target);
			await processDbUsageLogQueue();
			expect((await usage(target)).map(exactColumns)).toEqual([[], []]);

			await processInsightsAggregationJob();
			await processBillingJob();
			const rows = await usage(target);
			expect(rows).toHaveLength(2);
			for (const row of rows) {
				expect(row.processedAt).not.toBeNull();
				expect(row.billedAt).not.toBeNull();
				expect(row.insightsProcessedAt).not.toBeNull();
			}
			const aggregates = await insights(target);
			expect(aggregates).toMatchObject([{ totalCalls: 2 }]);
			const plans = await samples(target);
			expect(plans).toHaveLength(2);
			expect([...rows, ...aggregates, ...plans].flatMap(exactColumns)).toEqual(
				[],
			);
		},
	);

	test.each(["/* route: /orders */ SELECT ?", "SELECT ? -- route: /orders"])(
		"has no comment of another project (%s)",
		async (queryText) => {
			await call(shared, { queryText });
			await call(full, { queryText });
			await processDbUsageLogQueue();
			await processInsightsAggregationJob();
			const [ofShared] = await usage(shared);
			expect(ofShared.metadata).toEqual({
				method: "prepare",
				queryType: "SELECT",
			});
			expect(await insights(shared)).toEqual([]);
			expect(await samples(shared)).toEqual([]);
			expect(await insights(full)).toMatchObject([{ queryText }]);
		},
	);

	test("costs the same, and the account does not tell when", async () => {
		const before = (await account(off))?.updatedAt;
		for (const target of [off, full, shared]) {
			for (let index = 0; index < 3; index++) {
				await call(target);
			}
		}
		await processDbUsageLogQueue();
		await processBillingJob();
		await processBillingJob();
		const [ofOff, ofFull, ofShared] = [
			await account(off),
			await account(full),
			await account(shared),
		];
		expect(ofFull?.credits).toBe("999.999985");
		expect(ofOff?.credits).toBe(ofFull?.credits);
		expect(ofShared?.credits).toBe(ofFull?.credits);
		expect(ofOff?.updatedAt).toEqual(before);
		expect(ofShared?.updatedAt).toEqual(before);
		expect(ofFull?.updatedAt).not.toEqual(before);
	});

	test("is billed once if the call is delivered twice", async () => {
		const id = randomUUID();
		for (let delivery = 0; delivery < 2; delivery++) {
			await call(off, { id });
			await processDbUsageLogQueue();
			await processBillingJob();
		}
		expect(await usage(off)).toHaveLength(1);
		expect((await account(off))?.credits).toBe("999.999995");
	});

	test("is billed for every organization in one run", async () => {
		const other = {
			...(await seed("other", [RequestLogs.OFF])),
			anonymous: true,
		};
		await call(off);
		await call(other);
		await processDbUsageLogQueue();
		await processBillingJob();
		for (const target of [off, other]) {
			expect((await account(target))?.credits).toBe("999.999995");
		}
	});

	test("is never too old to be billed", async () => {
		const hourAgo = new Date(fullHour(Date.now()).getTime() - HOUR);
		await publishDbUsageLogEntry({
			id: randomUUID(),
			createdAt: hourAgo.toISOString(),
			organizationId: off.organizationId,
			databaseId: off.databaseId,
			rowsRead: 1,
			rowsWritten: 0,
			price: "0.000000001",
			anonymous: true,
		});
		await processDbUsageLogQueue();
		expect(await usage(off)).toMatchObject([{ createdAt: hourAgo }]);
	});

	test("writes no line that tells of a call", async () => {
		const info = vi.spyOn(logger, "info");
		await call(off);
		await processDbUsageLogQueue();
		await processInsightsAggregationJob();
		await processBillingJob();
		expect(await usage(off)).toHaveLength(1);
		expect(info).not.toHaveBeenCalled();
	});

	test("keeps its entries apart if one cannot be stored", async () => {
		const lines: string[] = [];
		const { unbound } = logger as unknown as {
			unbound: Record<string, (...args: unknown[]) => void>;
		};
		for (const level of ["warn", "error"]) {
			vi.spyOn(unbound, level).mockImplementation((...args) => {
				lines.push(JSON.stringify(args));
			});
		}
		const failing = vi.mocked(withStatementTimeout);
		await call(off);
		failing.mockRejectedValueOnce(new Error("batch"));
		await processDbUsageLogQueue();
		expect(await usage(off)).toHaveLength(1);

		await call(off);
		failing.mockRejectedValueOnce(new Error("batch"));
		failing.mockRejectedValueOnce(new Error("single"));
		await processDbUsageLogQueue();
		expect(await usage(off)).toHaveLength(1);
		expect(await getPendingDbUsageLogCount()).toBe(0);
		expect(lines).toHaveLength(4);
		expect(lines.join()).not.toMatch(/usage-(org|db)/);
	});
});

describe("the queue of database usage", () => {
	test("has no time in the ids with request logs off", async () => {
		await call(off);
		await call(full);
		expect(exactTimes(await known(ANONYMOUS_DB_USAGE_LOG_STREAM))).toEqual([]);
		expect(exactTimes(await known(DB_USAGE_LOG_STREAM))).not.toEqual([]);
		expect(await known(DB_USAGE_LOG_STREAM)).not.toContain(off.databaseId);
		await processDbUsageLogQueue();
		for (const stream of STREAMS.slice(0, 3)) {
			expect(await redisClient.xlen(stream)).toBe(0);
		}
	});

	test("hands over what a stopped worker had taken", async () => {
		await call(off);
		await call(full);
		expect(await consumeDbUsageLogEntries()).toHaveLength(2);
		expect(await getPendingDbUsageLogCount()).toBe(2);
		await abandon(DB_USAGE_LOG_STREAM);
		await abandon(ANONYMOUS_DB_USAGE_LOG_STREAM);
		const claimed = await claimPendingDbUsageLogEntries();
		expect(claimed.map(({ databaseId }) => databaseId).sort()).toEqual(
			[off.databaseId, full.databaseId].sort(),
		);
	});

	test.each(["off", "shared"])(
		"gives up an entry without its exact time (%s)",
		async (name) => {
			const target = name === "off" ? off : shared;
			const stream = target.anonymous
				? ANONYMOUS_DB_USAGE_LOG_STREAM
				: DB_USAGE_LOG_STREAM;
			await call(
				target,
				target.anonymous ? {} : { queryText: "/* /orders */ SELECT ?" },
			);
			await consumeDbUsageLogEntries();
			await giveUp(stream);
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			// Claims what is pending when it starts.
			await startDbUsageLogQueueProcessor();
			await expect
				.poll(() => redisClient.xlen(ANONYMOUS_DB_USAGE_LOG_DEAD_LETTER_STREAM))
				.toBe(1);
			await stopDbUsageLogQueueProcessor();
			const dead = await known(ANONYMOUS_DB_USAGE_LOG_DEAD_LETTER_STREAM);
			expect(dead).toContain(target.databaseId);
			expect(dead).not.toContain("/orders");
			expect(exactTimes(dead)).toEqual([]);
			expect(await redisClient.xlen(DB_USAGE_LOG_DEAD_LETTER_STREAM)).toBe(0);
			expect(await redisClient.xlen(stream)).toBe(0);
			expect(JSON.stringify(warn.mock.calls)).not.toMatch(/usage-(org|db)/);
		},
	);
});

describe("database usage with request logs full", () => {
	test("is stored, billed and logged as before", async () => {
		const info = vi.spyOn(logger, "info").mockImplementation(() => {});
		await call(full);
		await processDbUsageLogQueue();
		await processInsightsAggregationJob();
		await processBillingJob();
		const [row] = await usage(full);
		expect(exactColumns(row)).toEqual([
			"billedAt",
			"createdAt",
			"insightsProcessedAt",
			"processedAt",
		]);
		for (const stored of [
			...(await insights(full)),
			...(await samples(full)),
		]) {
			expect(exactColumns(stored)).toEqual(["createdAt", "id"]);
		}
		expect(info.mock.calls.map(([message]) => message)).toEqual([
			"Insights aggregation job completed",
			"Deducted organization credits",
			"Billing job cycle completed",
		]);
	});

	test("is dropped after five minutes in the queue, and given up with its time", async () => {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		await publishDbUsageLogEntry({
			id: randomUUID(),
			createdAt: new Date(Date.now() - 6 * 60_000).toISOString(),
			organizationId: full.organizationId,
			databaseId: full.databaseId,
			rowsRead: 1,
			rowsWritten: 0,
			price: "0.000000001",
		});
		await processDbUsageLogQueue();
		expect(await usage(full)).toEqual([]);

		await call(full);
		await consumeDbUsageLogEntries();
		await giveUp(DB_USAGE_LOG_STREAM);
		await claimPendingDbUsageLogEntries(60_000, 100, async () => false);
		const dead = await known(DB_USAGE_LOG_DEAD_LETTER_STREAM);
		expect(dead).toContain("failedAt");
		expect(exactTimes(dead)).not.toEqual([]);
	});
});
