import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, test } from "vitest";

import {
	ANONYMOUS_DB_USAGE_LOG_STREAM,
	closeRedisClient,
	DB_USAGE_LOG_STREAM,
	streamsRedisClient,
	type QueuedDbUsageLogEntry,
} from "@meetploy/cache";
import { withRequestLogContext } from "@meetploy/logger";
import { fullHour } from "@meetploy/shared";

import { enqueueDBUsage } from "./usage.js";

const databaseId = `usage-${randomUUID()}`;

async function entriesOf(stream: string): Promise<QueuedDbUsageLogEntry[]> {
	const messages = await streamsRedisClient.xrange(stream, "-", "+");
	return messages
		.map(([, fields]) => JSON.parse(fields[1]) as QueuedDbUsageLogEntry)
		.filter((entry) => entry.databaseId === databaseId);
}

/** Queues a call of a project and returns what is in the streams afterwards. */
async function call(requestLogs: "full" | "off", query: string) {
	withRequestLogContext({ requestLogs }, () => {
		enqueueDBUsage(
			"organization",
			databaseId,
			3,
			1,
			{ method: "prepare", queryType: "SELECT" },
			{ query, durationMs: 1.5, queryPlan: "SCAN users" },
		);
	});
	await expect
		.poll(
			async () =>
				(await entriesOf(DB_USAGE_LOG_STREAM)).length +
				(await entriesOf(ANONYMOUS_DB_USAGE_LOG_STREAM)).length,
		)
		.toBe(1);
	return {
		named: await entriesOf(DB_USAGE_LOG_STREAM),
		anonymous: await entriesOf(ANONYMOUS_DB_USAGE_LOG_STREAM),
	};
}

const textOf = (entry: QueuedDbUsageLogEntry) => entry.metadata?.queryText;

beforeEach(async () => {
	await streamsRedisClient.del(
		DB_USAGE_LOG_STREAM,
		ANONYMOUS_DB_USAGE_LOG_STREAM,
	);
});

afterAll(async () => {
	await streamsRedisClient.del(
		DB_USAGE_LOG_STREAM,
		ANONYMOUS_DB_USAGE_LOG_STREAM,
	);
	closeRedisClient();
});

const QUERY = `/* route: /orders/anna, trace=4bf92f3577b34da6 */ SELECT *
	FROM users -- don't cache for 10.1.2.3
	WHERE name = 'anna' AND note = '-- kept' AND id = 7
	AND flags = 0x1Fa AND rate = 2.5 -- the end`;

describe("usage of a database", () => {
	test("tells only the full hour with request logs off", async () => {
		const { named, anonymous } = await call("off", QUERY);
		expect(named).toEqual([]);
		expect(anonymous[0]).toMatchObject({
			anonymous: true,
			createdAt: fullHour(Date.now()).toISOString(),
			rowsRead: 3,
			rowsWritten: 1,
			price: "0.000001003",
		});
	});

	test("has no comment of the app with request logs off", async () => {
		const { anonymous } = await call("off", QUERY);
		expect(textOf(anonymous[0])).toBe(
			"SELECT * FROM users WHERE name = ? AND note = ? AND id = ? AND flags = ? AND rate = ?",
		);
		expect(JSON.stringify(anonymous)).not.toMatch(/anna|orders|10\.1|4bf9/);
	});

	test("does not end a comment that is cut off", async () => {
		const { anonymous } = await call("off", "SELECT 1 /* route: /orders");
		expect(textOf(anonymous[0])).toBe("SELECT ?");
	});

	test("is queued as before with request logs full", async () => {
		const before = Date.now();
		const { named, anonymous } = await call(
			"full",
			"/* route */ SELECT * FROM users WHERE id = 7",
		);
		expect(anonymous).toEqual([]);
		expect(named[0]).not.toHaveProperty("anonymous");
		expect(Date.parse(named[0].createdAt)).toBeGreaterThanOrEqual(before);
		expect(textOf(named[0])).toBe(
			"/* route */ SELECT * FROM users WHERE id = ?",
		);
	});
});
