import { afterAll, beforeEach, describe, expect, test } from "vitest";

import {
	db,
	eq,
	MessageStatus,
	OrganizationStatus,
	ProjectStatus,
	tables,
	WorkflowExecutionStatus,
} from "@meetploy/db";

import { INACTIVE_SCOPE_ERROR } from "./active-scope.js";
import { claimPendingQueueMessages } from "./queue-polling.js";
import { cancelInactiveExecutions } from "./workflow-polling.js";

const ORG_ID = "active-scope-org";
const PROJECT_ID = "active-scope-project";
const QUEUE_ID = "active-scope-queue";
const WORKFLOW_ID = "active-scope-workflow";
const MESSAGE_ID = "active-scope-message";
const EXECUTION_ID = "active-scope-execution";

async function cleanup(): Promise<void> {
	await db
		.delete(tables.queueMessage)
		.where(eq(tables.queueMessage.queueId, QUEUE_ID));
	await db
		.delete(tables.workflowExecution)
		.where(eq(tables.workflowExecution.workflowId, WORKFLOW_ID));
	await db.delete(tables.queue).where(eq(tables.queue.id, QUEUE_ID));
	await db.delete(tables.workflow).where(eq(tables.workflow.id, WORKFLOW_ID));
	await db.delete(tables.project).where(eq(tables.project.id, PROJECT_ID));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
}

async function deleteProject(): Promise<void> {
	await db
		.update(tables.project)
		.set({ status: ProjectStatus.DELETED })
		.where(eq(tables.project.id, PROJECT_ID));
}

async function deleteOrganization(): Promise<void> {
	await db
		.update(tables.organization)
		.set({ status: OrganizationStatus.DELETED })
		.where(eq(tables.organization.id, ORG_ID));
}

beforeEach(async () => {
	await cleanup();
	await db
		.insert(tables.organization)
		.values({ id: ORG_ID, name: "active scope org" });
	await db.insert(tables.project).values({
		id: PROJECT_ID,
		name: "active scope project",
		organizationId: ORG_ID,
		deploymentUrl: `${PROJECT_ID}.example.test`,
	});
	await db.insert(tables.queue).values({
		id: QUEUE_ID,
		name: "active-scope",
		organizationId: ORG_ID,
	});
	await db.insert(tables.workflow).values({
		id: WORKFLOW_ID,
		name: "active-scope",
		organizationId: ORG_ID,
	});
});

afterAll(cleanup);

describe("queue claim", () => {
	beforeEach(async () => {
		await db.insert(tables.queueMessage).values({
			id: MESSAGE_ID,
			queueId: QUEUE_ID,
			sourceProjectId: PROJECT_ID,
			deploymentHost: `${PROJECT_ID}.example.test`,
			payload: {},
			visibleAt: new Date(Date.now() - 60_000),
		});
	});

	async function message() {
		return await db.query.queueMessage.findFirst({
			where: { id: { eq: MESSAGE_ID } },
		});
	}

	async function claimedIds(): Promise<string[]> {
		return (await claimPendingQueueMessages()).map((m) => m.id);
	}

	test("claims a message of an active project", async () => {
		expect(await claimedIds()).toContain(MESSAGE_ID);
		expect((await message())?.status).toBe(MessageStatus.PROCESSING);
	});

	test("dead-letters a message of a deleted project", async () => {
		await deleteProject();

		expect(await claimedIds()).not.toContain(MESSAGE_ID);
		const row = await message();
		expect(row?.status).toBe(MessageStatus.DEAD_LETTER);
		expect(row?.lastError).toBe(INACTIVE_SCOPE_ERROR);
	});

	test("dead-letters a message of a deleted organization", async () => {
		await deleteOrganization();

		expect(await claimedIds()).not.toContain(MESSAGE_ID);
		expect((await message())?.status).toBe(MessageStatus.DEAD_LETTER);
	});
});

describe("workflow cancellation", () => {
	async function seedExecution(status: WorkflowExecutionStatus) {
		await db.insert(tables.workflowExecution).values({
			id: EXECUTION_ID,
			workflowId: WORKFLOW_ID,
			workflowName: "active-scope",
			sourceProjectId: PROJECT_ID,
			deploymentHost: `${PROJECT_ID}.example.test`,
			status,
		});
	}

	async function execution() {
		return await db.query.workflowExecution.findFirst({
			where: { id: { eq: EXECUTION_ID } },
		});
	}

	test("leaves executions of an active project alone", async () => {
		await seedExecution(WorkflowExecutionStatus.PENDING);

		expect(await cancelInactiveExecutions()).not.toContain(EXECUTION_ID);
		expect((await execution())?.status).toBe(WorkflowExecutionStatus.PENDING);
	});

	test("cancels a pending execution of a deleted project", async () => {
		await seedExecution(WorkflowExecutionStatus.PENDING);
		await deleteProject();

		expect(await cancelInactiveExecutions()).toContain(EXECUTION_ID);
		const row = await execution();
		expect(row?.status).toBe(WorkflowExecutionStatus.CANCELLED);
		expect(row?.errorMessage).toBe(INACTIVE_SCOPE_ERROR);
	});

	test("cancels a running execution of a deleted organization", async () => {
		await seedExecution(WorkflowExecutionStatus.RUNNING);
		await deleteOrganization();

		expect(await cancelInactiveExecutions()).toContain(EXECUTION_ID);
		expect((await execution())?.status).toBe(WorkflowExecutionStatus.CANCELLED);
	});

	test("does not touch finished executions", async () => {
		await seedExecution(WorkflowExecutionStatus.COMPLETED);
		await deleteProject();

		expect(await cancelInactiveExecutions()).not.toContain(EXECUTION_ID);
		expect((await execution())?.status).toBe(WorkflowExecutionStatus.COMPLETED);
	});
});
