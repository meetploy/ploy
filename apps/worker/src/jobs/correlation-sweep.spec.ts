import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import { redisClient } from "@meetploy/cache";
import {
	db,
	inArray,
	like,
	pool,
	tables,
	withStatementTimeout,
} from "@meetploy/db";

import {
	CORRELATION_CURSOR_KEY,
	processDiagnosticRetention,
} from "./diagnostic-aggregation.js";

import type * as MeetployDb from "@meetploy/db";

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal<typeof MeetployDb>();
	return {
		...actual,
		withStatementTimeout: vi.fn(actual.withStatementTimeout),
	};
});

const DAY_MS = 24 * 60 * 60 * 1000;
/** Sorts behind every other suite's links, so a run from here sees only ours. */
const PREFIX = "zz-sweep-";
const ORGANIZATION_ID = "sweeptest-org";

interface Statement {
	text: string;
	/** Rows returned or changed, or ids looked up, whichever is more. */
	size: number;
}

/** The statements on request_log and its links that `run` sends. */
async function recordStatements(run: () => Promise<void>): Promise<{
	links: Statement[];
	logs: Statement[];
}> {
	const statements: Statement[] = [];
	const spied = new Map<object, { mockRestore: () => void }>();
	const onAcquire = (client: object) => {
		if (spied.has(client)) {
			return;
		}
		const target = client as {
			query: (...args: unknown[]) => Promise<{ rowCount: number | null }>;
		};
		const query = target.query.bind(target);
		spied.set(
			client,
			vi.spyOn(target, "query").mockImplementation(async (...args) => {
				const [config, values] = args as [string | { text: string }, unknown];
				const result = await query(...args);
				const parameters = Array.isArray(values) ? values : [];
				statements.push({
					text: typeof config === "string" ? config : config.text,
					size: Math.max(
						result.rowCount ?? 0,
						parameters.length,
						...parameters.map((value) =>
							Array.isArray(value) ? value.length : 0,
						),
					),
				});
				return result;
			}),
		);
	};
	pool.on("acquire", onAcquire);
	try {
		await run();
	} finally {
		pool.off("acquire", onAcquire);
		for (const spy of spied.values()) {
			spy.mockRestore();
		}
	}
	return {
		links: statements.filter(({ text }) =>
			/request_log_correlation/.test(text),
		),
		logs: statements.filter(({ text }) => /from request_log\b/.test(text)),
	};
}

async function insertLinks(
	links: { name: string; ageDays: number; live?: boolean }[],
): Promise<void> {
	const createdAt = (ageDays: number) =>
		new Date(Date.now() - ageDays * DAY_MS);
	const live = links.filter((link) => link.live);
	if (live.length) {
		await db.insert(tables.requestLog).values(
			live.map(({ name, ageDays }) => ({
				id: PREFIX + name,
				deploymentId: "sweeptest-deployment",
				method: "GET",
				path: "/",
				url: "https://example.test/",
				headers: {},
				timestamp: createdAt(ageDays),
			})),
		);
	}
	await db.insert(tables.requestLogCorrelation).values(
		links.map(({ name, ageDays }) => ({
			requestId: PREFIX + name,
			requestLogId: PREFIX + name,
			createdAt: createdAt(ageDays),
		})),
	);
}

async function remainingLinks(): Promise<string[]> {
	const links = await db.query.requestLogCorrelation.findMany({
		where: { requestId: { like: `${PREFIX}%` } },
		columns: { requestId: true },
		orderBy: { requestId: "asc" },
	});
	return links.map((link) => link.requestId.slice(PREFIX.length));
}

const numbered = (count: number, ageDays: number) =>
	Array.from({ length: count }, (_, index) => ({
		name: String(index).padStart(5, "0"),
		ageDays,
	}));

async function cleanup(): Promise<void> {
	await db
		.delete(tables.requestLogCorrelation)
		.where(like(tables.requestLogCorrelation.requestId, `${PREFIX}%`));
	await db
		.delete(tables.requestLog)
		.where(like(tables.requestLog.id, `${PREFIX}%`));
	await db
		.delete(tables.organization)
		.where(inArray(tables.organization.id, [ORGANIZATION_ID]));
	await redisClient.del(CORRELATION_CURSOR_KEY);
}

describe("correlation sweep", () => {
	beforeEach(async () => {
		vi.mocked(withStatementTimeout).mockClear();
		await cleanup();
		await redisClient.set(CORRELATION_CURSOR_KEY, PREFIX);
	});

	afterAll(cleanup);

	test("removes an orphan older than every retention, never a live link", async () => {
		await insertLinks([
			{ name: "live-old", ageDays: 400, live: true },
			{ name: "live-recent", ageDays: 1, live: true },
			{ name: "orphan-old", ageDays: 366 },
		]);

		await processDiagnosticRetention();

		expect(await remainingLinks()).toEqual(["live-old", "live-recent"]);
	});

	test("reads no request log for links that may still have theirs", async () => {
		await insertLinks([
			{ name: "live", ageDays: 300, live: true },
			{ name: "orphan", ageDays: 364 },
		]);

		const { links, logs } = await recordStatements(processDiagnosticRetention);

		expect(links).toHaveLength(1);
		expect(logs).toEqual([]);
		// Kept until it is older than the longest retention.
		expect(await remainingLinks()).toEqual(["live", "orphan"]);
	});

	test("goes by the longest retention an organization has", async () => {
		await db.insert(tables.organization).values({
			id: ORGANIZATION_ID,
			name: "Sweep test",
			logRetentionDays: 500,
		});
		await insertLinks([
			{ name: "orphan-499", ageDays: 499 },
			{ name: "orphan-501", ageDays: 501 },
		]);

		await processDiagnosticRetention();

		expect(await remainingLinks()).toEqual(["orphan-499"]);
	});

	test("keeps every statement small", async () => {
		await insertLinks(numbered(1200, 400));

		const { links, logs } = await recordStatements(processDiagnosticRetention);

		expect(await remainingLinks()).toEqual([]);
		expect(logs.length).toBeGreaterThan(0);
		expect(
			Math.max(...[...links, ...logs].map(({ size }) => size)),
		).toBeLessThanOrEqual(500);
	});

	test("looks at no more than its share of links in one run", async () => {
		await insertLinks(numbered(6100, 400));

		await processDiagnosticRetention();
		expect(await remainingLinks()).toHaveLength(100);

		await processDiagnosticRetention();
		expect(await remainingLinks()).toEqual([]);
		// The end of the table: the next run starts over.
		expect(await redisClient.get(CORRELATION_CURSOR_KEY)).toBe("");
	});

	test("goes on where a run broke off", async () => {
		await insertLinks(numbered(5000, 400));
		const sweepPage = vi.mocked(withStatementTimeout).getMockImplementation()!;
		vi.mocked(withStatementTimeout)
			.mockImplementationOnce(sweepPage)
			.mockRejectedValueOnce(
				new Error("canceling statement due to statement timeout"),
			);

		await expect(processDiagnosticRetention()).rejects.toThrow(
			"Diagnostic retention steps failed",
		);
		const left = await remainingLinks();
		expect(left.length).toBeLessThan(5000);
		expect(await redisClient.get(CORRELATION_CURSOR_KEY)).toBe(
			`${PREFIX}${String(5000 - left.length - 1).padStart(5, "0")}`,
		);

		await processDiagnosticRetention();
		expect(await remainingLinks()).toEqual([]);
	});
});
