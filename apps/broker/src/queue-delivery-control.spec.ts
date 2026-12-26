import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import { db, eq, MessageStatus, tables } from "@meetploy/db";

import { processQueueMessage } from "./queue-polling.js";

type Module = Record<string, unknown>;

const mocks = vi.hoisted(() => ({
	record: vi.fn(),
	failure: vi.fn(),
	fetch: vi.fn(),
}));
vi.mock("@meetploy/instrumentation", async (importOriginal) => ({
	...(await importOriginal<Module>()),
	recordPlatformOperation: mocks.record,
}));
vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<Module>()),
	handlerInternalFetch: mocks.fetch,
	recordProjectFailure: mocks.failure,
}));

const RUN = randomUUID();
const ORG_ID = `queue-control-org-${RUN}`;
const QUEUE_ID = `queue-control-queue-${RUN}`;
const PROJECT_ID = `queue-control-project-${RUN}`;
const HOST = "queue-control.example.test";

let messageId = "";

async function cleanup(): Promise<void> {
	await db
		.delete(tables.queueMessage)
		.where(eq(tables.queueMessage.queueId, QUEUE_ID));
	await db.delete(tables.queue).where(eq(tables.queue.id, QUEUE_ID));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
}

/** Seeds a claimed message and delivers it with the given handler response. */
async function deliver(attempt: number, response: Response): Promise<void> {
	await db.insert(tables.queueMessage).values({
		id: messageId,
		queueId: QUEUE_ID,
		deploymentHost: HOST,
		sourceProjectId: PROJECT_ID,
		payload: {},
		status: MessageStatus.PROCESSING,
		attempt,
		visibleAt: new Date(Date.now() + 30_000),
	});
	mocks.fetch.mockResolvedValue(response);
	await processQueueMessage({
		id: messageId,
		createdAt: new Date(),
		attempt,
		payload: {},
		deploymentHost: HOST,
		queueId: QUEUE_ID,
		sourceProjectId: PROJECT_ID,
		sourceDeploymentId: null,
		queueName: "queue-control",
		maxAttempts: 3,
		visibilityTimeoutSeconds: 30,
		requestLogsOff: true,
	});
}

function failureResponse(body: Record<string, unknown>): Response {
	return Response.json({ success: false, ...body }, { status: 500 });
}

async function message() {
	return await db.query.queueMessage.findFirst({
		where: { id: { eq: messageId } },
	});
}

beforeEach(async () => {
	vi.clearAllMocks();
	messageId = `queue-control-message-${randomUUID()}`;
	await cleanup();
	await db
		.insert(tables.organization)
		.values({ id: ORG_ID, name: "queue control org" });
	await db.insert(tables.queue).values({
		id: QUEUE_ID,
		name: "queue-control",
		organizationId: ORG_ID,
		maxAttempts: 3,
	});
});

afterAll(cleanup);

describe("handler-controlled queue deliveries", () => {
	test("redelivers after the delay the handler asked for", async () => {
		const before = Date.now();
		await deliver(
			1,
			failureResponse({
				error: "Retry requested (attempt 1/3)",
				retryDelayMs: 600_000,
			}),
		);
		const after = Date.now();

		const row = await message();
		expect(row?.status).toBe(MessageStatus.PENDING);
		expect(row?.lastError).toBe("Retry requested (attempt 1/3)");
		expect(row?.visibleAt.getTime()).toBeGreaterThanOrEqual(before + 600_000);
		expect(row?.visibleAt.getTime()).toBeLessThanOrEqual(after + 600_000);
		expect(mocks.record).toHaveBeenCalledWith("queue_attempt", "failure");
		expect(mocks.failure).not.toHaveBeenCalled();
	});

	test("still dead-letters a delayed retry on the last attempt", async () => {
		await deliver(3, failureResponse({ error: "later", retryDelayMs: 1000 }));

		const row = await message();
		expect(row?.status).toBe(MessageStatus.DEAD_LETTER);
		expect(row?.lastError).toBe("later");
		expect(mocks.failure).toHaveBeenCalledOnce();
	});

	test("dead-letters right away and alerts when the handler asks", async () => {
		await deliver(
			1,
			failureResponse({ error: "Invalid order", deadLetter: true }),
		);

		const row = await message();
		expect(row?.status).toBe(MessageStatus.DEAD_LETTER);
		expect(row?.deadLetteredAt).not.toBeNull();
		expect(row?.lastError).toBe("Invalid order");
		expect(mocks.record).toHaveBeenCalledWith("queue", "failure");
		expect(mocks.failure).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				projectId: PROJECT_ID,
				type: "QueueDeadLetterError",
				error: "Invalid order",
			}),
		);
	});

	test("keeps the backoff and raw error for a worker without control fields", async () => {
		const body = { success: false, error: "Error: upstream down" };
		const before = Date.now();
		await deliver(2, Response.json(body, { status: 500 }));
		const after = Date.now();

		const row = await message();
		expect(row?.status).toBe(MessageStatus.PENDING);
		expect(row?.lastError).toBe(
			`Handler returned 500: ${JSON.stringify(body)}`,
		);
		expect(row?.visibleAt.getTime()).toBeGreaterThanOrEqual(before + 2_000);
		expect(row?.visibleAt.getTime()).toBeLessThanOrEqual(after + 2_000);
	});

	test("acknowledges a successful delivery", async () => {
		await deliver(1, Response.json({ success: true }));

		expect((await message())?.status).toBe(MessageStatus.ACKNOWLEDGED);
		expect(mocks.record).toHaveBeenCalledWith("queue", "success");
	});
});
