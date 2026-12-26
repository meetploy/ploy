import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { queueRoutes } from "./routes/queue.js";

const mocks = vi.hoisted(() => ({
	set: vi.fn(),
	where: vi.fn(),
	returning: vi.fn(),
	record: vi.fn(),
	find: vi.fn(),
}));
vi.mock("@meetploy/instrumentation", () => ({
	recordPlatformOperation: mocks.record,
}));
vi.mock("@meetploy/logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("@meetploy/db", async () => {
	const { pgTable, text, integer, timestamp } = await import(
		"drizzle-orm/pg-core"
	);
	return {
		db: {
			update: () => ({ set: mocks.set }),
			query: { queueMessage: { findFirst: mocks.find } },
		},
		tables: {
			queueMessage: pgTable("queue_message", {
				id: text(),
				status: text(),
				attempt: integer(),
				sourceProjectId: text(),
				createdAt: timestamp(),
				updatedAt: timestamp(),
				visibleAt: timestamp(),
				acknowledgedAt: timestamp(),
				deadLetteredAt: timestamp(),
			}),
			queueMessageDelivery: pgTable("delivery", {
				id: text(),
				messageId: text(),
				attempt: integer(),
			}),
		},
		WorkflowExecutionStatus: { PENDING: "pending", RUNNING: "running" },
		RequestLogs: { FULL: "full", OFF: "off" },
		MessageStatus: {
			PROCESSING: "processing",
			PENDING: "pending",
			ACKNOWLEDGED: "acknowledged",
			DEAD_LETTER: "dead_letter",
		},
	};
});
function callback(path: string) {
	return queueRoutes.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			messageId: "message",
			deliveryId: "old-delivery",
			error: "failed",
		}),
	});
}
function registerQueueCallbackTests() {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.set.mockReturnValue({ where: mocks.where });
		mocks.where.mockReturnValue({ returning: mocks.returning });
		mocks.find.mockResolvedValue({
			id: "message",
			attempt: 2,
			queue: { maxAttempts: 3 },
		});
	});
	test.each(["/ack", "/retry"])(
		"%s rejects stale delivery outcome for a newer processing attempt",
		async (path) => {
			mocks.returning
				.mockResolvedValueOnce([{ attempt: 1 }])
				.mockResolvedValueOnce([]);
			expect((await callback(path)).status).toBe(200);
			expect(
				new PgDialect().sqlToQuery(mocks.where.mock.calls[0][0]).params,
			).toEqual(["old-delivery", "message"]);
			expect(
				new PgDialect().sqlToQuery(mocks.where.mock.calls[1][0]).params,
			).toEqual(["message", "processing", 1]);
			expect(mocks.record).not.toHaveBeenCalled();
		},
	);
	test.each(["/ack", "/retry"])(
		"%s ignores a missing or mismatched delivery",
		async (path) => {
			mocks.returning.mockResolvedValue([]);
			expect((await callback(path)).status).toBe(200);
			expect(mocks.set).toHaveBeenCalledTimes(1);
			expect(mocks.record).not.toHaveBeenCalled();
		},
	);
	test("ack counts the winning delivery once", async () => {
		mocks.returning
			.mockResolvedValueOnce([{ attempt: 2 }])
			.mockResolvedValueOnce([{ id: "message" }]);
		expect((await callback("/ack")).status).toBe(200);
		expect(mocks.record.mock.calls).toEqual([
			["queue_attempt", "success"],
			["queue", "success"],
		]);
		mocks.record.mockClear();
		mocks.returning
			.mockResolvedValueOnce([{ attempt: 2 }])
			.mockResolvedValueOnce([]);
		await callback("/ack");
		expect(mocks.record).not.toHaveBeenCalled();
	});
}
describe("queue callback metric deduplication", registerQueueCallbackTests);
