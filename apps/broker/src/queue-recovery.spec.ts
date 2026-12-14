import { randomUUID } from "node:crypto";

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { db, eq, MessageStatus, tables } from "@meetploy/db";
import { QUEUE_MAX_RETRY_DELAY_MS } from "@meetploy/shared";

import { recordQueueOutcome } from "./operation-outcomes.js";
import {
	ABANDONED_DELIVERY_ERROR,
	failedDeliveryValues,
	pollQueueMessages,
	recoverAbandonedQueueMessages,
} from "./queue-polling.js";

type Module = Record<string, unknown>;

const mocks = vi.hoisted(() => ({ record: vi.fn(), failure: vi.fn() }));
vi.mock("@meetploy/instrumentation", async (importOriginal) => ({
	...(await importOriginal<Module>()),
	recordPlatformOperation: mocks.record,
}));
vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<Module>()),
	recordProjectFailure: mocks.failure,
}));

const RUN = randomUUID();
const ORG_ID = `queue-recovery-org-${RUN}`;
const QUEUE_ID = `queue-recovery-queue-${RUN}`;
const PROJECT_ID = `queue-recovery-project-${RUN}`;
const MINUTE = 60_000;
const GRACE_MS = 15 * MINUTE;
// The sweep runs at a fixed instant far in the past, so it only matches this
// spec's rows, never other fixtures sharing the test database.
const NOW = Date.UTC(2001, 0, 1) + Math.floor(Math.random() * 86_400_000);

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

async function seedProcessing(options: {
	attempt: number;
	claimedAgoMs: number;
	visibleInMs: number;
	sourceProjectId?: string;
}): Promise<void> {
	await db.insert(tables.queueMessage).values({
		id: messageId,
		queueId: QUEUE_ID,
		deploymentHost: "queue-recovery.example.test",
		sourceProjectId: options.sourceProjectId,
		payload: {},
		status: MessageStatus.PROCESSING,
		attempt: options.attempt,
		createdAt: new Date(NOW - options.claimedAgoMs - MINUTE),
		updatedAt: new Date(NOW - options.claimedAgoMs),
		visibleAt: new Date(NOW + options.visibleInMs),
	});
}

async function recover(): Promise<number> {
	return await recoverAbandonedQueueMessages(NOW);
}

async function message() {
	return await db.query.queueMessage.findFirst({
		where: { id: { eq: messageId } },
	});
}

beforeEach(async () => {
	vi.clearAllMocks();
	messageId = `queue-recovery-message-${randomUUID()}`;
	await cleanup();
	await db
		.insert(tables.organization)
		.values({ id: ORG_ID, name: "queue recovery org" });
	await db.insert(tables.queue).values({
		id: QUEUE_ID,
		name: "queue-recovery",
		organizationId: ORG_ID,
		maxAttempts: 3,
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(cleanup);

describe("failedDeliveryValues", () => {
	test("backs off exponentially up to a minute", () => {
		const now = 1_000_000;
		const delay = (attempt: number) =>
			failedDeliveryValues(attempt, 100, "e", now).visibleAt!.getTime() - now;

		expect(delay(1)).toBe(1_000);
		expect(delay(2)).toBe(2_000);
		expect(delay(3)).toBe(4_000);
		expect(delay(20)).toBe(60_000);
	});

	test("dead-letters the last attempt", () => {
		expect(failedDeliveryValues(3, 3, "boom", 0)).toEqual({
			status: MessageStatus.DEAD_LETTER,
			deadLetteredAt: new Date(0),
			lastError: "boom",
		});
	});

	test("uses the delay a handler asked for instead of the backoff", () => {
		expect(
			failedDeliveryValues(1, 3, { error: "later", retryDelayMs: 90_000 }, 0),
		).toEqual({
			status: MessageStatus.PENDING,
			visibleAt: new Date(90_000),
			lastError: "later",
		});
		expect(
			failedDeliveryValues(2, 3, { error: "now", retryDelayMs: 0 }, 0)
				.visibleAt,
		).toEqual(new Date(0));
	});

	test("clamps a requested delay to the maximum", () => {
		expect(
			failedDeliveryValues(1, 3, { error: "e", retryDelayMs: 1e12 }, 0)
				.visibleAt,
		).toEqual(new Date(QUEUE_MAX_RETRY_DELAY_MS));
	});

	test("dead-letters a delayed retry on the last attempt", () => {
		expect(
			failedDeliveryValues(3, 3, { error: "later", retryDelayMs: 1000 }, 0),
		).toEqual({
			status: MessageStatus.DEAD_LETTER,
			deadLetteredAt: new Date(0),
			lastError: "later",
		});
	});

	test("dead-letters right away when the handler asks for it", () => {
		expect(
			failedDeliveryValues(1, 3, { error: "bad", deadLetter: true }, 0),
		).toEqual({
			status: MessageStatus.DEAD_LETTER,
			deadLetteredAt: new Date(0),
			lastError: "bad",
		});
	});
});

describe("abandoned queue deliveries", () => {
	test("returns a delivery whose broker stopped to the queue", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
		});

		expect(await recover()).toBe(1);

		const recovered = await message();
		expect(recovered?.status).toBe(MessageStatus.PENDING);
		expect(recovered?.attempt).toBe(1);
		expect(recovered?.lastError).toBe(ABANDONED_DELIVERY_ERROR);
		expect(recovered?.visibleAt.getTime()).toBe(NOW + 1_000);
		expect(mocks.record).toHaveBeenCalledWith("queue_attempt", "failure");
		expect(mocks.record).not.toHaveBeenCalledWith("queue", "failure");
	});

	test("recovers a delivery exactly at its visibility timeout and grace", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: GRACE_MS,
			visibleInMs: 0,
		});

		expect(await recover()).toBe(1);
		expect((await message())?.status).toBe(MessageStatus.PENDING);
	});

	test("leaves a delivery claimed just under the grace ago alone", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: GRACE_MS - 1,
			visibleInMs: -GRACE_MS,
		});

		expect(await recover()).toBe(0);
		expect((await message())?.status).toBe(MessageStatus.PROCESSING);
	});

	test("leaves a delivery just inside its visibility timeout alone", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: 30 * MINUTE,
			visibleInMs: 1,
		});

		expect(await recover()).toBe(0);
		expect((await message())?.status).toBe(MessageStatus.PROCESSING);
	});

	test("dead-letters an abandoned last attempt and alerts", async () => {
		await seedProcessing({
			attempt: 3,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
			sourceProjectId: PROJECT_ID,
		});

		await recover();

		const row = await message();
		expect(row?.status).toBe(MessageStatus.DEAD_LETTER);
		expect(row?.deadLetteredAt).not.toBeNull();
		expect(row?.lastError).toBe(ABANDONED_DELIVERY_ERROR);
		expect(mocks.record).toHaveBeenCalledWith("queue", "failure");
		expect(mocks.failure).toHaveBeenCalledOnce();
		expect(mocks.failure).toHaveBeenCalledWith(
			expect.objectContaining({
				projectId: PROJECT_ID,
				type: "QueueDeadLetterError",
				error: ABANDONED_DELIVERY_ERROR,
			}),
		);
	});

	test("discards a late result of the abandoned attempt", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
		});
		await recover();

		await recordQueueOutcome(
			messageId,
			"success",
			{ status: MessageStatus.ACKNOWLEDGED, acknowledgedAt: new Date() },
			1,
		);

		expect((await message())?.status).toBe(MessageStatus.PENDING);
	});

	test("keeps a redelivery when the abandoned attempt reports late", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
		});
		await recover();
		await db
			.update(tables.queueMessage)
			.set({ status: MessageStatus.PROCESSING, attempt: 2 })
			.where(eq(tables.queueMessage.id, messageId));

		await recordQueueOutcome(
			messageId,
			"success",
			{ status: MessageStatus.ACKNOWLEDGED, acknowledgedAt: new Date() },
			1,
		);

		const row = await message();
		expect(row?.status).toBe(MessageStatus.PROCESSING);
		expect(row?.attempt).toBe(2);
	});

	test("concurrent sweeps return a delivery to the queue once", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
		});

		await Promise.all([recover(), recover()]);

		const row = await message();
		expect(row?.status).toBe(MessageStatus.PENDING);
		expect(row?.attempt).toBe(1);
	});

	test("concurrent sweeps alert a dead-lettered delivery once", async () => {
		await seedProcessing({
			attempt: 3,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
			sourceProjectId: PROJECT_ID,
		});

		await Promise.all([recover(), recover()]);

		expect((await message())?.status).toBe(MessageStatus.DEAD_LETTER);
		expect(mocks.failure).toHaveBeenCalledOnce();
		expect(mocks.failure).toHaveBeenCalledWith(
			expect.objectContaining({
				projectId: PROJECT_ID,
				type: "QueueDeadLetterError",
			}),
		);
	});

	test("a failed recovery does not stop deliveries", async () => {
		await db.insert(tables.queueMessage).values({
			id: messageId,
			queueId: QUEUE_ID,
			payload: {},
			visibleAt: new Date(Date.now() - 1_000),
		});
		vi.spyOn(db.query.queueMessage, "findMany").mockRejectedValueOnce(
			new Error("recovery bug"),
		);

		await expect(pollQueueMessages()).rejects.toThrow(
			"Recovering abandoned queue messages failed: recovery bug",
		);

		// Claimed, then dead-lettered for its missing deployment host.
		await vi.waitFor(async () => {
			const row = await message();
			expect(row?.attempt).toBe(1);
			expect(row?.status).toBe(MessageStatus.DEAD_LETTER);
		});
	});
});
