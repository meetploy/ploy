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

import { recordQueueOutcome } from "./operation-outcomes.js";
import {
	ABANDONED_DELIVERY_ERROR,
	claimPendingQueueMessages,
	failedDeliveryValues,
	pollQueueMessages,
	recoverAbandonedQueueMessages,
} from "./queue-polling.js";

import type * as Tools from "@meetploy/tools";

const recordProjectFailure = vi.hoisted(() => vi.fn());

vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<typeof Tools>()),
	recordProjectFailure,
}));

const ORG_ID = "queue-recovery-org";
const QUEUE_ID = "queue-recovery-queue";
const MESSAGE_ID = "queue-recovery-message";
const MINUTE = 60_000;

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
	const now = Date.now();
	await db.insert(tables.queueMessage).values({
		id: MESSAGE_ID,
		queueId: QUEUE_ID,
		sourceProjectId: options.sourceProjectId,
		deploymentHost: "queue-recovery.example.test",
		payload: {},
		status: MessageStatus.PROCESSING,
		attempt: options.attempt,
		createdAt: new Date(now - options.claimedAgoMs - MINUTE),
		updatedAt: new Date(now - options.claimedAgoMs),
		visibleAt: new Date(now + options.visibleInMs),
	});
}

async function message() {
	return await db.query.queueMessage.findFirst({
		where: { id: { eq: MESSAGE_ID } },
	});
}

beforeEach(async () => {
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
	recordProjectFailure.mockClear();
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
});

describe("abandoned queue deliveries", () => {
	test("returns a delivery whose broker stopped to the queue", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
		});

		expect(await recoverAbandonedQueueMessages()).toBe(1);

		const recovered = await message();
		expect(recovered?.status).toBe(MessageStatus.PENDING);
		expect(recovered?.attempt).toBe(1);
		expect(recovered?.lastError).toBe(ABANDONED_DELIVERY_ERROR);

		await db
			.update(tables.queueMessage)
			.set({ visibleAt: new Date(Date.now() - 1_000) })
			.where(eq(tables.queueMessage.id, MESSAGE_ID));
		const claimed = await claimPendingQueueMessages();
		expect(claimed.find((m) => m.id === MESSAGE_ID)?.attempt).toBe(2);
	});

	test("leaves a long delivery within the in-flight grace alone", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: 5 * MINUTE,
			visibleInMs: -4 * MINUTE,
		});

		expect(await recoverAbandonedQueueMessages()).toBe(0);
		expect((await message())?.status).toBe(MessageStatus.PROCESSING);
	});

	test("leaves a delivery within its visibility timeout alone", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: 30 * MINUTE,
			visibleInMs: 30 * MINUTE,
		});

		expect(await recoverAbandonedQueueMessages()).toBe(0);
		expect((await message())?.status).toBe(MessageStatus.PROCESSING);
	});

	test("dead-letters an abandoned last attempt", async () => {
		await seedProcessing({
			attempt: 3,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
		});

		await recoverAbandonedQueueMessages();

		const row = await message();
		expect(row?.status).toBe(MessageStatus.DEAD_LETTER);
		expect(row?.deadLetteredAt).not.toBeNull();
		expect(row?.lastError).toBe(ABANDONED_DELIVERY_ERROR);
	});

	test("discards a late result of the abandoned attempt", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
		});
		await recoverAbandonedQueueMessages();

		await recordQueueOutcome(
			MESSAGE_ID,
			"success",
			{ status: MessageStatus.ACKNOWLEDGED, acknowledgedAt: new Date() },
			1,
		);

		expect((await message())?.status).toBe(MessageStatus.PENDING);
	});

	test("concurrent sweeps return a delivery to the queue once", async () => {
		await seedProcessing({
			attempt: 1,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
		});

		await Promise.all([
			recoverAbandonedQueueMessages(),
			recoverAbandonedQueueMessages(),
		]);

		const row = await message();
		expect(row?.status).toBe(MessageStatus.PENDING);
		expect(row?.attempt).toBe(1);
	});

	test("concurrent sweeps alert a dead-lettered delivery once", async () => {
		await seedProcessing({
			attempt: 3,
			claimedAgoMs: 20 * MINUTE,
			visibleInMs: -19 * MINUTE,
			sourceProjectId: "queue-recovery-project",
		});

		await Promise.all([
			recoverAbandonedQueueMessages(),
			recoverAbandonedQueueMessages(),
		]);

		expect((await message())?.status).toBe(MessageStatus.DEAD_LETTER);
		expect(recordProjectFailure).toHaveBeenCalledTimes(1);
		expect(recordProjectFailure).toHaveBeenCalledWith(
			expect.objectContaining({
				projectId: "queue-recovery-project",
				type: "QueueDeadLetterError",
			}),
		);
	});

	test("a failed recovery does not stop deliveries", async () => {
		await db.insert(tables.queueMessage).values({
			id: MESSAGE_ID,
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
