import { createServer } from "node:http";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	closeDatabase,
	CronExecutionStatus,
	db,
	eq,
	RequestLogs,
	tables,
} from "@meetploy/db";
import { triggerCronBinding } from "@meetploy/tools";

import {
	claimCronRuns,
	failAbandonedCronRuns,
	findActiveCronBindings,
	pollCronBindings,
} from "./cron-polling.js";
import {
	exactColumns,
	recordLines,
	type SeededProject,
	seedProject,
} from "./request-logs.test-helpers.js";

import type { AddressInfo } from "node:net";

// The poller claims every binding it finds.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const { RUNNING, COMPLETED, FAILED } = CronExecutionStatus;
const MINUTE = 60_000;

/** Stands in for the handler, and looks at the row while the app runs. */
let answer: () => { status: number; body: string };
let scheduledTimes: number[];
let during: Execution | undefined;
const handler = createServer((request, response) => {
	void (async () => {
		request.resume();
		scheduledTimes.push(Number(request.headers["x-ploy-cron-scheduled-time"]));
		during = (await executions()).find(
			({ id }) => id === request.headers["x-ploy-cron-execution-id"],
		);
		const { status, body } = answer();
		response.writeHead(status).end(body);
	})();
});

let off: SeededProject;
let full: SeededProject;
let lines: string[];

const executions = async () => await db.query.cronExecution.findMany();
type Execution = Awaited<ReturnType<typeof executions>>[number];

async function bind(project: SeededProject, cronExpression = "* * * * * *") {
	const [binding] = await db
		.insert(tables.projectCronBinding)
		.values({
			projectId: project.projectId,
			bindingName: "CLEANUP",
			cronExpression,
		})
		.returning();
	return binding;
}

const bindingRow = async (id: string) =>
	await db.query.projectCronBinding.findFirst({ where: { id } });

/** Polls once and waits until the run it started has ended. */
async function runDueTick(): Promise<Execution> {
	await pollCronBindings(false);
	return await vi.waitFor(async () => {
		const rows = await executions();
		expect(rows).toHaveLength(1);
		expect(rows[0].status).not.toBe(RUNNING);
		return rows[0];
	});
}

/** What a broker leaves behind that stops right after it claimed a run. */
async function claimOnly(): Promise<Execution> {
	const [binding] = await findActiveCronBindings();
	const tick = new Date();
	tick.setMilliseconds(0);
	const [{ execution }] = await claimCronRuns(
		[{ binding, tick, tickSecond: tick.getTime() / 1000 }],
		false,
	);
	return execution;
}

const HOUR = 60 * MINUTE;
const hourOf = (time: number) => new Date(time - (time % HOUR));

beforeAll(async () => {
	off = await seedProject(RequestLogs.OFF);
	full = await seedProject(RequestLogs.FULL);
	await new Promise<void>((resolve) => handler.listen(0, "127.0.0.1", resolve));
	const { port } = handler.address() as AddressInfo;
	vi.stubEnv("HANDLER_URL", `http://127.0.0.1:${String(port)}`);
	lines = recordLines();
});

beforeEach(async () => {
	await db.delete(tables.cronExecution);
	await db.delete(tables.projectCronBinding);
	await db.delete(tables.liveLog);
	await db
		.update(tables.project)
		.set({ requestLogs: RequestLogs.OFF })
		.where(eq(tables.project.id, off.projectId));
	answer = () => ({ status: 200, body: "{}" });
	scheduledTimes = [];
	during = undefined;
	lines.length = 0;
});

afterAll(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	handler.close();
	await closeDatabase();
	await database.drop();
});

describe("a cron run of a project with request logs off", () => {
	test("has only the times it needs, and none when it is done", async () => {
		const binding = await bind(off);
		const done = await runDueTick();

		expect(during && exactColumns(during)).toEqual(
			// A tick may be on the hour.
			expect.arrayContaining(["triggeredAt"]),
		);
		expect(during).toMatchObject({
			status: RUNNING,
			createdAt: hourOf(Date.now()),
			scheduledTime: new Date(scheduledTimes[0]),
		});
		expect(done).toMatchObject({
			status: COMPLETED,
			durationMs: expect.any(Number),
			completedAt: expect.any(Date),
		});
		expect(exactColumns(done)).toEqual([]);

		// The tick stays, so that it does not fire again.
		const claimed = await bindingRow(binding.id);
		expect(claimed?.lastTriggeredTick).toBe(scheduledTimes[0] / 1000);
		expect(claimed && exactColumns(claimed)).toEqual(["createdAt", "id"]);
	});

	test("has no exact time left when it fails", async () => {
		await bind(off);
		answer = () => ({ status: 500, body: '{"error":"no stock"}' });
		const failed = await runDueTick();
		expect(failed).toMatchObject({
			status: FAILED,
			errorMessage: expect.stringContaining("no stock"),
		});
		expect(exactColumns(failed)).toEqual([]);
		await vi.waitFor(async () => {
			const logged = await db.query.liveLog.findMany();
			expect(logged).toHaveLength(1);
			expect(JSON.stringify(logged)).not.toContain(failed.id);
		});
	});

	test("has no exact time left when the handler cannot be reached", async () => {
		await bind(off);
		const url = process.env.HANDLER_URL;
		vi.stubEnv("HANDLER_URL", "http://127.0.0.1:1");
		try {
			const failed = await runDueTick();
			expect(failed.status).toBe(FAILED);
			expect(exactColumns(failed)).toEqual([]);
		} finally {
			vi.stubEnv("HANDLER_URL", url);
		}
	});

	test.each(["", " and its cron is removed"])(
		"has no exact time left when its broker stops%s",
		async (removed) => {
			await bind(off);
			const run = await claimOnly();
			expect(exactColumns(run)).toContain("triggeredAt");
			if (removed) {
				await db.delete(tables.projectCronBinding);
			}
			expect(
				await failAbandonedCronRuns(new Date(Date.now() + 59 * MINUTE)),
			).toBe(0);
			expect(
				await failAbandonedCronRuns(new Date(Date.now() + 61 * MINUTE)),
			).toBe(1);
			const [failed] = await executions();
			expect(failed.status).toBe(FAILED);
			expect(failed.completedAt).not.toBeNull();
			expect(exactColumns(failed)).toEqual([]);
		},
	);

	test("is stored the same way when it is started by hand", async () => {
		const run = await triggerCronBinding(await bind(off, "0 0 1 1 *"));
		expect(run.status).toBe(COMPLETED);
		expect(exactColumns(run)).toEqual([]);
		expect(await executions()).toEqual([run]);
	});

	test("is rounded if the setting is turned off while it runs", async () => {
		await db
			.update(tables.project)
			.set({ requestLogs: RequestLogs.FULL })
			.where(eq(tables.project.id, off.projectId));
		await bind(off);
		const run = await claimOnly();
		expect(exactColumns(run)).toEqual(
			expect.arrayContaining(["createdAt", "id", "triggeredAt"]),
		);
		await db
			.update(tables.project)
			.set({ requestLogs: RequestLogs.OFF })
			.where(eq(tables.project.id, off.projectId));
		await failAbandonedCronRuns(new Date(Date.now() + 61 * MINUTE));
		// Its id is replaced when the stored data of the project is deleted.
		expect(exactColumns((await executions())[0])).toEqual(["id"]);
	});

	test("is not mentioned in what the broker writes down", async () => {
		await bind(off);
		await runDueTick();
		expect(lines).toEqual([]);

		await db.delete(tables.cronExecution);
		await db.delete(tables.projectCronBinding);
		await bind(off);
		answer = () => ({ status: 500, body: "no stock" });
		const { id } = await runDueTick();
		await vi.waitFor(() => expect(lines).toHaveLength(1));
		for (const secret of [id, "jobs-", "no stock", "CLEANUP"]) {
			expect(lines[0]).not.toContain(secret);
		}
	});
});

describe("a cron run of a project with request logs full", () => {
	test("is stored and logged as before", async () => {
		const before = Date.now();
		const binding = await bind(full);
		const done = await runDueTick();
		expect(done.status).toBe(COMPLETED);
		expect(done.scheduledTime.getTime()).toBe(scheduledTimes[0]);
		for (const time of [done.createdAt, done.triggeredAt, done.completedAt]) {
			expect(time?.getTime()).toBeGreaterThanOrEqual(before);
			expect(time?.getTime()).toBeLessThanOrEqual(Date.now());
		}
		expect(exactColumns(done)).toContain("id");
		const claimed = await bindingRow(binding.id);
		expect(claimed?.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
		expect(lines).toEqual([
			expect.stringContaining("Cron execution completed"),
		]);
		expect(lines[0]).toContain("CLEANUP");
	});

	test("keeps its times when its broker stops", async () => {
		await bind(full);
		const run = await claimOnly();
		await failAbandonedCronRuns(new Date(Date.now() + 61 * MINUTE));
		const [failed] = await executions();
		expect(failed).toMatchObject({
			id: run.id,
			status: FAILED,
			createdAt: run.createdAt,
			scheduledTime: run.scheduledTime,
			triggeredAt: run.triggeredAt,
		});
	});
});
