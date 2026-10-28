import { afterAll, beforeEach, describe, expect, test } from "vitest";

import {
	CronExecutionStatus,
	db,
	eq,
	OrganizationStatus,
	ProjectStatus,
	tables,
} from "@meetploy/db";

import {
	ABANDONED_CRON_RUN_MS,
	claimDueTicks,
	failAbandonedCronRuns,
	findActiveCronBindings,
} from "./cron-polling.js";

const ORG_ID = "cron-claim-org";
const PROJECT_ID = "cron-claim-project";
const BINDING_A = "cron-claim-a";
const BINDING_B = "cron-claim-b";

async function cleanup(): Promise<void> {
	for (const id of [BINDING_A, BINDING_B]) {
		await db
			.delete(tables.projectCronBinding)
			.where(eq(tables.projectCronBinding.id, id));
	}
	await db.delete(tables.project).where(eq(tables.project.id, PROJECT_ID));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
}

async function seedBinding(id: string, lastTriggeredTick: number | null) {
	await db.insert(tables.projectCronBinding).values({
		id,
		projectId: PROJECT_ID,
		bindingName: id,
		cronExpression: "* * * * *",
		lastTriggeredTick,
	});
}

async function tickOf(id: string): Promise<number | null> {
	const row = await db.query.projectCronBinding.findFirst({
		where: { id: { eq: id } },
		columns: { lastTriggeredTick: true },
	});
	return row?.lastTriggeredTick ?? null;
}

describe("cron tick claim", () => {
	beforeEach(async () => {
		await cleanup();
		await db
			.insert(tables.organization)
			.values({ id: ORG_ID, name: "cron claim org" });
		await db.insert(tables.project).values({
			id: PROJECT_ID,
			name: "cron claim project",
			organizationId: ORG_ID,
			deploymentUrl: `${PROJECT_ID}.example.test`,
		});
	});

	afterAll(cleanup);

	test("claims a binding that has never fired", async () => {
		await seedBinding(BINDING_A, null);

		const claimed = await claimDueTicks([
			{ binding: { id: BINDING_A }, tickSecond: 1000 },
		]);

		expect([...claimed]).toEqual([BINDING_A]);
		expect(await tickOf(BINDING_A)).toBe(1000);
	});

	test("does not re-claim a tick that already fired", async () => {
		await seedBinding(BINDING_A, 1000);

		const claimed = await claimDueTicks([
			{ binding: { id: BINDING_A }, tickSecond: 1000 },
		]);

		expect(claimed.size).toBe(0);
		expect(await tickOf(BINDING_A)).toBe(1000);
	});

	test("claims a newer tick for an already-fired binding", async () => {
		await seedBinding(BINDING_A, 1000);

		const claimed = await claimDueTicks([
			{ binding: { id: BINDING_A }, tickSecond: 1060 },
		]);

		expect([...claimed]).toEqual([BINDING_A]);
		expect(await tickOf(BINDING_A)).toBe(1060);
	});

	test("never moves a tick backwards", async () => {
		await seedBinding(BINDING_A, 2000);

		const claimed = await claimDueTicks([
			{ binding: { id: BINDING_A }, tickSecond: 1000 },
		]);

		expect(claimed.size).toBe(0);
		expect(await tickOf(BINDING_A)).toBe(2000);
	});

	test("claims several bindings at different ticks in one statement", async () => {
		await seedBinding(BINDING_A, null);
		await seedBinding(BINDING_B, 500);

		const claimed = await claimDueTicks([
			{ binding: { id: BINDING_A }, tickSecond: 1000 },
			{ binding: { id: BINDING_B }, tickSecond: 2000 },
		]);

		expect([...claimed].sort()).toEqual([BINDING_A, BINDING_B].sort());
		expect(await tickOf(BINDING_A)).toBe(1000);
		expect(await tickOf(BINDING_B)).toBe(2000);
	});

	test("claims only the eligible subset of a batch", async () => {
		await seedBinding(BINDING_A, null);
		await seedBinding(BINDING_B, 5000);

		const claimed = await claimDueTicks([
			{ binding: { id: BINDING_A }, tickSecond: 1000 },
			// Already past this tick, so it must not be claimed.
			{ binding: { id: BINDING_B }, tickSecond: 4000 },
		]);

		expect([...claimed]).toEqual([BINDING_A]);
		expect(await tickOf(BINDING_B)).toBe(5000);
	});

	test("only one of two concurrent pollers wins the same tick", async () => {
		await seedBinding(BINDING_A, null);

		const [first, second] = await Promise.all([
			claimDueTicks([{ binding: { id: BINDING_A }, tickSecond: 1000 }]),
			claimDueTicks([{ binding: { id: BINDING_A }, tickSecond: 1000 }]),
		]);

		expect(first.size + second.size).toBe(1);
		expect(await tickOf(BINDING_A)).toBe(1000);
	});

	test("is a no-op for an empty batch", async () => {
		const claimed = await claimDueTicks([]);
		expect(claimed.size).toBe(0);
	});

	test("loads bindings of an active project", async () => {
		await seedBinding(BINDING_A, null);

		const ids = (await findActiveCronBindings()).map((b) => b.id);

		expect(ids).toContain(BINDING_A);
	});

	test("skips bindings of a deleted project", async () => {
		await seedBinding(BINDING_A, null);
		await db
			.update(tables.project)
			.set({ status: ProjectStatus.DELETED })
			.where(eq(tables.project.id, PROJECT_ID));

		const ids = (await findActiveCronBindings()).map((b) => b.id);

		expect(ids).not.toContain(BINDING_A);
	});

	test("skips bindings of a deleted organization", async () => {
		await seedBinding(BINDING_A, null);
		await db
			.update(tables.organization)
			.set({ status: OrganizationStatus.DELETED })
			.where(eq(tables.organization.id, ORG_ID));

		const ids = (await findActiveCronBindings()).map((b) => b.id);

		expect(ids).not.toContain(BINDING_A);
	});
});

describe("abandoned cron runs", () => {
	const STALE = "cron-abandoned-stale";
	const RECENT = "cron-abandoned-recent";
	const DONE = "cron-abandoned-done";
	const now = new Date();
	const ago = (ms: number) => new Date(now.getTime() - ms);

	async function cleanupRuns(): Promise<void> {
		for (const id of [STALE, RECENT, DONE]) {
			await db
				.delete(tables.cronExecution)
				.where(eq(tables.cronExecution.id, id));
		}
	}

	async function seedRun(
		id: string,
		triggeredAt: Date,
		status: CronExecutionStatus,
	): Promise<void> {
		await db.insert(tables.cronExecution).values({
			id,
			bindingName: "tick",
			cronExpression: "* * * * *",
			scheduledTime: triggeredAt,
			triggeredAt,
			status,
		});
	}

	async function run(id: string) {
		return await db.query.cronExecution.findFirst({
			where: { id: { eq: id } },
		});
	}

	beforeEach(cleanupRuns);
	afterAll(cleanupRuns);

	test("fails only runs still running past the cutoff", async () => {
		await seedRun(
			STALE,
			ago(ABANDONED_CRON_RUN_MS + 60_000),
			CronExecutionStatus.RUNNING,
		);
		await seedRun(RECENT, ago(60_000), CronExecutionStatus.RUNNING);
		await seedRun(
			DONE,
			ago(ABANDONED_CRON_RUN_MS + 60_000),
			CronExecutionStatus.COMPLETED,
		);

		expect(await failAbandonedCronRuns(now)).toBeGreaterThanOrEqual(1);

		const stale = await run(STALE);
		expect(stale?.status).toBe(CronExecutionStatus.FAILED);
		expect(stale?.completedAt).not.toBeNull();
		expect(stale?.errorMessage).toContain("Abandoned");
		expect((await run(RECENT))?.status).toBe(CronExecutionStatus.RUNNING);
		expect((await run(DONE))?.status).toBe(CronExecutionStatus.COMPLETED);
	});
});
