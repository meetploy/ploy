import { afterAll, beforeEach, describe, expect, test } from "vitest";

import {
	db,
	eq,
	inArray,
	MessageStatus,
	OrganizationPlan,
	tables,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import { DEFAULT_WORKER_JOB_CONCURRENCY } from "@meetploy/shared";

import { admitCronRun, trackCronRun } from "./cron-polling.js";
import { claimPendingQueueMessages } from "./queue-polling.js";
import {
	findDispatchableExecutions,
	loadCompletedSteps,
	suspendExecution,
} from "./workflow-polling.js";

const ORG_ID = "admission-org";
const PROJECT_A = "admission-project-a";
const PROJECT_B = "admission-project-b";
const QUEUE_ID = "admission-queue";
const WORKFLOW_ID = "admission-workflow";
const FREE_QUEUE_CAP = DEFAULT_WORKER_JOB_CONCURRENCY.queue.free;
const FREE_WORKFLOW_CAP = DEFAULT_WORKER_JOB_CONCURRENCY.workflow.free;

async function cleanup(): Promise<void> {
	await db
		.delete(tables.queueMessage)
		.where(eq(tables.queueMessage.queueId, QUEUE_ID));
	const executions = await db.query.workflowExecution.findMany({
		where: { workflowId: { eq: WORKFLOW_ID } },
		columns: { id: true },
	});
	if (executions.length > 0) {
		await db.delete(tables.workflowStepExecution).where(
			inArray(
				tables.workflowStepExecution.workflowExecutionId,
				executions.map((execution) => execution.id),
			),
		);
	}
	await db
		.delete(tables.workflowExecution)
		.where(eq(tables.workflowExecution.workflowId, WORKFLOW_ID));
	await db.delete(tables.queue).where(eq(tables.queue.id, QUEUE_ID));
	await db.delete(tables.workflow).where(eq(tables.workflow.id, WORKFLOW_ID));
	await db
		.delete(tables.project)
		.where(inArray(tables.project.id, [PROJECT_A, PROJECT_B]));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
}

beforeEach(async () => {
	await cleanup();
	await db
		.insert(tables.organization)
		.values({ id: ORG_ID, name: "admission org" });
	for (const id of [PROJECT_A, PROJECT_B]) {
		await db.insert(tables.project).values({
			id,
			name: id,
			organizationId: ORG_ID,
			deploymentUrl: `${id}.example.test`,
		});
	}
	await db
		.insert(tables.queue)
		.values({ id: QUEUE_ID, name: "admission", organizationId: ORG_ID });
	await db
		.insert(tables.workflow)
		.values({ id: WORKFLOW_ID, name: "admission", organizationId: ORG_ID });
});

afterAll(cleanup);

describe("queue admission", () => {
	async function enqueue(projectId: string, count: number): Promise<void> {
		await db.insert(tables.queueMessage).values(
			Array.from({ length: count }, (_, i) => ({
				id: `admission-${projectId}-${String(i)}`,
				queueId: QUEUE_ID,
				sourceProjectId: projectId,
				deploymentHost: `${projectId}.example.test`,
				payload: {},
				visibleAt: new Date(Date.now() - 60_000 + i),
			})),
		);
	}

	async function countByStatus(projectId: string, status: MessageStatus) {
		const rows = await db.query.queueMessage.findMany({
			where: { sourceProjectId: { eq: projectId }, status },
			columns: { id: true },
		});
		return rows.length;
	}

	test("keeps a project's in-flight messages within its plan's cap", async () => {
		await enqueue(PROJECT_A, FREE_QUEUE_CAP + 3);

		await claimPendingQueueMessages();
		await claimPendingQueueMessages();

		expect(await countByStatus(PROJECT_A, MessageStatus.PROCESSING)).toBe(
			FREE_QUEUE_CAP,
		);
		expect(await countByStatus(PROJECT_A, MessageStatus.PENDING)).toBe(3);
	});

	test("lets other projects through a capped project's backlog", async () => {
		await enqueue(PROJECT_A, FREE_QUEUE_CAP + 5);
		await claimPendingQueueMessages();
		await enqueue(PROJECT_B, 1);

		await claimPendingQueueMessages();

		expect(await countByStatus(PROJECT_B, MessageStatus.PROCESSING)).toBe(1);
	});

	test("counts a long delivery past its visibility timeout as in flight", async () => {
		await enqueue(PROJECT_A, FREE_QUEUE_CAP + 1);
		await claimPendingQueueMessages();
		await db
			.update(tables.queueMessage)
			.set({ visibleAt: new Date(Date.now() - 1_000) })
			.where(eq(tables.queueMessage.status, MessageStatus.PROCESSING));

		await claimPendingQueueMessages();

		expect(await countByStatus(PROJECT_A, MessageStatus.PROCESSING)).toBe(
			FREE_QUEUE_CAP,
		);
	});

	test("gives paid plans a larger cap", async () => {
		await db
			.update(tables.organization)
			.set({ plan: OrganizationPlan.PRO })
			.where(eq(tables.organization.id, ORG_ID));
		await enqueue(PROJECT_A, FREE_QUEUE_CAP + 1);

		await claimPendingQueueMessages();

		expect(await countByStatus(PROJECT_A, MessageStatus.PROCESSING)).toBe(
			FREE_QUEUE_CAP + 1,
		);
	});
});

describe("workflow admission", () => {
	async function seed(
		id: string,
		projectId: string,
		status = WorkflowExecutionStatus.PENDING,
		resumeAt: Date | null = null,
	): Promise<void> {
		await db.insert(tables.workflowExecution).values({
			id,
			workflowId: WORKFLOW_ID,
			workflowName: "admission",
			sourceProjectId: projectId,
			deploymentHost: `${projectId}.example.test`,
			status,
			resumeAt,
			createdAt: new Date(Date.now() - 60_000),
		});
	}

	async function dispatchable(): Promise<string[]> {
		return (await findDispatchableExecutions())
			.map((execution) => execution.id)
			.filter((id) => id.startsWith("admission-"));
	}

	test("dispatches up to the cap minus running executions", async () => {
		await seed("admission-running", PROJECT_A, WorkflowExecutionStatus.RUNNING);
		for (let i = 0; i < FREE_WORKFLOW_CAP + 2; i++) {
			await seed(`admission-a-${String(i)}`, PROJECT_A);
		}
		await seed("admission-b", PROJECT_B);

		const ids = await dispatchable();

		expect(ids.filter((id) => id.startsWith("admission-a-"))).toHaveLength(
			FREE_WORKFLOW_CAP - 1,
		);
		expect(ids).toContain("admission-b");
	});

	test("waits for a sleeping execution's resume time", async () => {
		await seed(
			"admission-sleeping",
			PROJECT_A,
			WorkflowExecutionStatus.PENDING,
			new Date(Date.now() + 60_000),
		);
		await seed(
			"admission-woken",
			PROJECT_B,
			WorkflowExecutionStatus.PENDING,
			new Date(Date.now() - 1_000),
		);

		const ids = await dispatchable();

		expect(ids).not.toContain("admission-sleeping");
		expect(ids).toContain("admission-woken");
	});

	test("returns a suspended execution to the pending pool", async () => {
		await seed("admission-suspend", PROJECT_A, WorkflowExecutionStatus.RUNNING);
		const startedAt = new Date(Date.now() - 60_000);
		const dispatchedAt = new Date();
		await db
			.update(tables.workflowExecution)
			.set({ startedAt, dispatchedAt })
			.where(eq(tables.workflowExecution.id, "admission-suspend"));
		const resumeAt = Date.now() + 30_000;

		await suspendExecution("admission-suspend", resumeAt, dispatchedAt);

		const row = await db.query.workflowExecution.findFirst({
			where: { id: { eq: "admission-suspend" } },
		});
		expect(row?.status).toBe(WorkflowExecutionStatus.PENDING);
		expect(row?.resumeAt?.getTime()).toBe(resumeAt);
		expect(row?.dispatchedAt).toBeNull();
		// The sleep moves the start forward so it does not count toward the
		// workflow's timeout.
		const shiftedMs = row!.startedAt!.getTime() - startedAt.getTime();
		expect(shiftedMs).toBeGreaterThan(29_000);
		expect(shiftedMs).toBeLessThanOrEqual(30_000);
	});

	test("keeps the start time of an execution suspended between steps", async () => {
		await seed("admission-between", PROJECT_A, WorkflowExecutionStatus.RUNNING);
		const startedAt = new Date(Date.now() - 60_000);
		const dispatchedAt = new Date();
		await db
			.update(tables.workflowExecution)
			.set({ startedAt, dispatchedAt })
			.where(eq(tables.workflowExecution.id, "admission-between"));

		await suspendExecution("admission-between", null, dispatchedAt);

		const row = await db.query.workflowExecution.findFirst({
			where: { id: { eq: "admission-between" } },
		});
		expect(row?.startedAt?.getTime()).toBe(startedAt.getTime());
	});

	test("does not resurrect a cancelled execution", async () => {
		await seed(
			"admission-cancelled",
			PROJECT_A,
			WorkflowExecutionStatus.CANCELLED,
		);

		const dispatchedAt = new Date();
		await db
			.update(tables.workflowExecution)
			.set({ dispatchedAt })
			.where(eq(tables.workflowExecution.id, "admission-cancelled"));

		await suspendExecution("admission-cancelled", null, dispatchedAt);

		const row = await db.query.workflowExecution.findFirst({
			where: { id: { eq: "admission-cancelled" } },
		});
		expect(row?.status).toBe(WorkflowExecutionStatus.CANCELLED);
	});

	test("sends completed step outputs with the dispatch", async () => {
		await seed("admission-steps", PROJECT_A, WorkflowExecutionStatus.RUNNING);
		await db.insert(tables.workflowStepExecution).values([
			{
				workflowExecutionId: "admission-steps",
				stepName: "done",
				stepIndex: 0,
				status: WorkflowStepExecutionStatus.COMPLETED,
				output: { __ployStepIo: true, input: null, output: { n: 1 } },
				idempotencyKey: "admission-steps:done",
			},
			{
				workflowExecutionId: "admission-steps",
				stepName: "running",
				stepIndex: 1,
				status: WorkflowStepExecutionStatus.RUNNING,
				idempotencyKey: "admission-steps:running",
			},
		]);

		expect(await loadCompletedSteps("admission-steps")).toEqual({
			done: { n: 1 },
		});
	});
});

describe("cron admission", () => {
	test("waits for a binding's run in flight", async () => {
		const binding = { id: "admission-cron", projectId: PROJECT_A };
		let finish!: () => void;
		const run = trackCronRun(
			binding,
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);

		expect(admitCronRun(binding, 5)).toBe(false);
		expect(
			admitCronRun({ id: "admission-cron-2", projectId: PROJECT_A }, 1),
		).toBe(false);
		expect(
			admitCronRun({ id: "admission-cron-3", projectId: PROJECT_B }, 1),
		).toBe(true);

		finish();
		await run;
		expect(admitCronRun(binding, 1)).toBe(true);
	});

	test("counts runs reserved earlier in the same poll", () => {
		const reserved = new Map([[PROJECT_A, 1]]);
		expect(
			admitCronRun(
				{ id: "admission-cron-4", projectId: PROJECT_A },
				1,
				reserved,
			),
		).toBe(false);
	});
});
