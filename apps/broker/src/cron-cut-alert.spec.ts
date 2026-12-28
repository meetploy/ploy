import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	CronExecutionStatus,
	db,
	eq,
	ProjectKind,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import * as tools from "@meetploy/tools";

import {
	ABANDONED_CRON_RUN_MS,
	failAbandonedCronRuns,
} from "./cron-polling.js";

vi.mock("@meetploy/tools", { spy: true });

const ID = "cron-cut-alert";
const HOUR_MS = 60 * 60_000;
const NOW = new Date("2026-03-10T05:00:00Z");

async function clean() {
	await db.delete(tables.liveLog).where(eq(tables.liveLog.deploymentId, ID));
	await db
		.delete(tables.cronExecution)
		.where(eq(tables.cronExecution.projectCronBindingId, ID));
	await db.delete(tables.project).where(eq(tables.project.id, ID));
	await db.delete(tables.organization).where(eq(tables.organization.id, ID));
}

beforeEach(async () => {
	await clean();
	await db.insert(tables.organization).values({ id: ID, name: ID });
	await db.insert(tables.project).values({
		id: ID,
		name: ID,
		organizationId: ID,
		deploymentUrl: `${ID}.example.test`,
		latestDeploymentId: ID,
		kind: ProjectKind.DYNAMIC,
	});
	await db.insert(tables.projectCronBinding).values({
		id: ID,
		projectId: ID,
		bindingName: "NIGHTLY",
		cronExpression: "0 3 * * *",
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(clean);

async function startRun(
	startedAt: Date,
	status = CronExecutionStatus.RUNNING,
): Promise<string> {
	const [run] = await db
		.insert(tables.cronExecution)
		.values({
			projectCronBindingId: ID,
			bindingName: "NIGHTLY",
			cronExpression: "0 3 * * *",
			scheduledTime: startedAt,
			triggeredAt: startedAt,
			status,
		})
		.returning();
	return run.id;
}

const startedToday = () => startRun(new Date("2026-03-10T03:00:00Z"));

async function statusOf(id: string) {
	const run = await db.query.cronExecution.findFirst({ where: { id } });
	return run?.status;
}

async function reports() {
	return await db.query.liveLog.findMany({
		where: { deploymentId: ID },
		orderBy: { traceId: "asc" },
	});
}

function reportText(report: Awaited<ReturnType<typeof reports>>[number]) {
	return (report.message as { message: string }).message;
}

describe("a cron run whose broker is gone", () => {
	test("is reported like any other failed run, with its next time", async () => {
		const run = await startedToday();

		expect(await failAbandonedCronRuns(NOW)).toBe(1);

		const [report, ...more] = await reports();
		expect(more).toEqual([]);
		expect(report).toMatchObject({
			level: "error",
			requestUrl: "/_ploy/cron/NIGHTLY",
			traceId: run,
			metadata: {
				source: "cron",
				issueKey: "cron:NIGHTLY",
				alertKey: `cron:NIGHTLY:${run}`,
				cronExecutionId: run,
			},
		});
		expect(reportText(report)).toBe(
			"CronExecutionError: Cron NIGHTLY failed: Cut off, most likely by a Ploy release or restart. The job runs again at its next scheduled time, 2026-03-11 03:00 UTC. The run of 2026-03-10 03:00 UTC is not started again, and whether it finished is not known.",
		);
		expect(await statusOf(run)).toBe(CronExecutionStatus.FAILED);
	});

	test("is reported once by two brokers and after a restart", async () => {
		await startedToday();

		const counts = await Promise.all([
			failAbandonedCronRuns(NOW),
			failAbandonedCronRuns(NOW),
		]);
		await failAbandonedCronRuns(new Date(NOW.getTime() + HOUR_MS));

		expect(counts.sort()).toEqual([0, 1]);
		expect(await reports()).toHaveLength(1);
	});

	test("is still reported when the broker stops before the report is stored", async () => {
		const run = await startedToday();
		vi.mocked(tools.insertProjectFailure).mockRejectedValueOnce(
			new Error("broker stopped"),
		);

		await expect(failAbandonedCronRuns(NOW)).rejects.toThrow("broker stopped");
		expect(await statusOf(run)).toBe(CronExecutionStatus.RUNNING);

		await failAbandonedCronRuns(NOW);
		expect(await statusOf(run)).toBe(CronExecutionStatus.FAILED);
		expect(await reports()).toHaveLength(1);
	});

	test("is not reported when its outcome is recorded already", async () => {
		await startRun(
			new Date("2026-03-10T03:00:00Z"),
			CronExecutionStatus.FAILED,
		);
		await startRun(
			new Date("2026-03-10T03:00:00Z"),
			CronExecutionStatus.COMPLETED,
		);

		expect(await failAbandonedCronRuns(NOW)).toBe(0);
		expect(await reports()).toEqual([]);
	});

	test("is only marked, not reported, when it started over a day ago", async () => {
		const old = await Promise.all(
			[25, 48, 24 * 30, 24 * 365].map((hours) =>
				startRun(new Date(NOW.getTime() - hours * HOUR_MS)),
			),
		);
		const recent = await startRun(new Date(NOW.getTime() - 23 * HOUR_MS));

		expect(await failAbandonedCronRuns(NOW)).toBe(5);

		for (const id of old) {
			expect(await statusOf(id)).toBe(CronExecutionStatus.FAILED);
		}
		expect((await reports()).map((report) => report.traceId)).toEqual([recent]);
	});

	test("may still be going before the limit, and is left alone", async () => {
		const run = await startRun(
			new Date(NOW.getTime() - ABANDONED_CRON_RUN_MS + 60_000),
		);

		expect(await failAbandonedCronRuns(NOW)).toBe(0);
		expect(await statusOf(run)).toBe(CronExecutionStatus.RUNNING);
		expect(await reports()).toEqual([]);
	});

	test("names the next time of the schedule as it is now", async () => {
		await startedToday();
		await db
			.update(tables.projectCronBinding)
			.set({ cronExpression: "*/20 6 * * *" })
			.where(eq(tables.projectCronBinding.id, ID));

		await failAbandonedCronRuns(NOW);

		expect(reportText((await reports())[0])).toContain(
			"The job runs again at its next scheduled time, 2026-03-10 06:00 UTC.",
		);
	});

	test.each([
		["never comes due", "0 0 30 2 *"],
		["cannot be read", "whenever"],
	])("names no time when its schedule %s", async (_, cronExpression) => {
		await startedToday();
		await db
			.update(tables.projectCronBinding)
			.set({ cronExpression })
			.where(eq(tables.projectCronBinding.id, ID));

		await failAbandonedCronRuns(NOW);

		const text = reportText((await reports())[0]);
		expect(text).toContain("Its schedule has no next time.");
		expect(text).not.toContain("runs again");
	});

	test("is not reported when its trigger or project no longer runs", async () => {
		await startedToday();
		await db
			.update(tables.project)
			.set({ status: ProjectStatus.INACTIVE })
			.where(eq(tables.project.id, ID));
		expect(await failAbandonedCronRuns(NOW)).toBe(1);

		await startedToday();
		await db
			.update(tables.project)
			.set({ status: ProjectStatus.ACTIVE })
			.where(eq(tables.project.id, ID));
		await db
			.delete(tables.projectCronBinding)
			.where(eq(tables.projectCronBinding.id, ID));
		expect(await failAbandonedCronRuns(NOW)).toBe(1);

		expect(await reports()).toEqual([]);
	});
});
