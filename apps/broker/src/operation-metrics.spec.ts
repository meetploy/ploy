import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { logger } from "@meetploy/logger";

import { failAbandonedCronRuns } from "./cron-polling.js";
import {
	recordQueueOutcome,
	recordWorkflowOutcome,
} from "./operation-outcomes.js";
import { measureBrokerPoll } from "./poll-metrics.js";
import { processQueueMessage } from "./queue-polling.js";
import { processWorkflowExecution } from "./workflow-polling.js";

const mocks = vi.hoisted(() => ({
	update: vi.fn(),
	set: vi.fn(),
	where: vi.fn(),
	returning: vi.fn(),
	record: vi.fn(),
	fetch: vi.fn(),
	failure: vi.fn(),
	queue: vi.fn(),
}));
vi.mock("@meetploy/instrumentation", () => ({
	recordPlatformOperation: mocks.record,
	runBackgroundTask: vi.fn(),
}));
vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@meetploy/tools", () => ({
	handlerInternalFetch: mocks.fetch,
	recordProjectFailure: mocks.failure,
	startPollingLoop: vi.fn(),
}));
vi.mock("@meetploy/db", async () => {
	const { and, eq, lt } = await import("drizzle-orm");
	const { pgTable, text, integer, timestamp } = await import(
		"drizzle-orm/pg-core"
	);
	return {
		and,
		eq,
		lt,
		db: {
			update: mocks.update,
			query: {
				workflow: { findFirst: async () => undefined },
				workflowStepExecution: { findMany: async () => [] },
				queue: { findFirst: mocks.queue },
				cronExecution: { findMany: async () => [] },
			},
		},
		tables: {
			queueMessage: pgTable("queue_message", {
				id: text(),
				status: text(),
				attempt: integer(),
			}),
			workflowExecution: pgTable("workflow_execution", {
				id: text(),
				status: text(),
			}),
			cronExecution: pgTable("cron_execution", {
				id: text(),
				status: text(),
				triggeredAt: timestamp(),
			}),
			workflowStepExecution: {},
			workflow: {},
		},
		MessageStatus: {
			PROCESSING: "processing",
			PENDING: "pending",
			ACKNOWLEDGED: "acknowledged",
			DEAD_LETTER: "dead_letter",
		},
		WorkflowExecutionStatus: {
			PENDING: "pending",
			RUNNING: "running",
			COMPLETED: "completed",
			FAILED: "failed",
			CANCELLED: "cancelled",
		},
		WorkflowStepExecutionStatus: {
			PENDING: "pending",
			RUNNING: "running",
			COMPLETED: "completed",
		},
		CronExecutionStatus: { RUNNING: "running", FAILED: "failed" },
		ProjectStatus: { ACTIVE: "active" },
		OrganizationStatus: { ACTIVE: "active" },
		isDatabaseUnavailableError: () => false,
	};
});
function registerOperationMetricsTests() {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.update.mockReturnValue({ set: mocks.set });
		mocks.set.mockReturnValue({ where: mocks.where });
		mocks.where.mockReturnValue({ returning: mocks.returning });
		mocks.returning.mockResolvedValue([{ id: "operation" }]);
	});
	test.each(["success", "failure"] as const)(
		"counts a workflow %s only for affected nonterminal rows",
		async (outcome) => {
			await recordWorkflowOutcome("operation", outcome, {});
			expect(mocks.record.mock.calls).toEqual([["workflow", outcome]]);
			const query = new PgDialect().sqlToQuery(mocks.where.mock.calls[0][0]);
			expect(query.params).toEqual(["operation", "pending", "running"]);
			mocks.returning.mockResolvedValue([]);
			await recordWorkflowOutcome("operation", outcome, {});
			expect(mocks.record).toHaveBeenCalledTimes(1);
		},
	);
	test.each(["acknowledged", "dead_letter", "pending"])(
		"queue %s distinguishes attempts from terminal outcomes",
		async (status) => {
			const outcome = status === "acknowledged" ? "success" : "failure";
			await recordQueueOutcome(
				"operation",
				outcome,
				{ status: status as never },
				2,
			);
			expect(mocks.record.mock.calls).toEqual(
				status === "pending"
					? [["queue_attempt", "failure"]]
					: [
							["queue_attempt", outcome],
							["queue", outcome],
						],
			);
			expect(
				new PgDialect().sqlToQuery(mocks.where.mock.calls[0][0]).params,
			).toEqual(["operation", "processing", 2]);
			mocks.record.mockClear();
			mocks.returning.mockResolvedValue([]);
			await recordQueueOutcome(
				"operation",
				outcome,
				{ status: status as never },
				2,
			);
			expect(mocks.record).not.toHaveBeenCalled();
		},
	);
	test("a failed workflow is logged for its project once", async () => {
		mocks.returning.mockResolvedValue([
			{
				id: "execution",
				workflowId: "workflow",
				workflowName: "orders",
				sourceProjectId: "project",
				traceId: null,
			},
		]);
		await recordWorkflowOutcome("execution", "failure", {
			errorMessage: "TypeError: boom",
		});
		expect(mocks.failure).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				projectId: "project",
				source: "workflow",
				type: "WorkflowExecutionError",
				subject: "orders",
				error: "TypeError: boom",
				traceId: "execution",
			}),
		);
		mocks.failure.mockClear();
		await recordWorkflowOutcome("execution", "success", {});
		mocks.returning.mockResolvedValue([]);
		await recordWorkflowOutcome("execution", "failure", {});
		expect(mocks.failure).not.toHaveBeenCalled();
	});
	test("only a dead-lettered queue message is logged for its project", async () => {
		mocks.queue.mockResolvedValue({ name: "emails" });
		mocks.returning.mockResolvedValue([
			{
				id: "message",
				queueId: "queue",
				sourceProjectId: "project",
				attempt: 3,
			},
		]);
		await recordQueueOutcome(
			"message",
			"failure",
			{ status: "pending" as never, lastError: "retry" },
			3,
		);
		expect(mocks.failure).not.toHaveBeenCalled();
		await recordQueueOutcome(
			"message",
			"failure",
			{ status: "dead_letter" as never, lastError: "Handler returned 500" },
			3,
		);
		expect(mocks.failure).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				projectId: "project",
				source: "queue",
				type: "QueueDeadLetterError",
				subject: "emails",
				error: "Handler returned 500",
				traceId: "message",
			}),
		);
	});
	test("abandoned cron recovery counts only rows it transitions", async () => {
		mocks.returning
			.mockResolvedValueOnce([{ id: "a" }, { id: "b" }])
			.mockResolvedValueOnce([]);
		expect(await failAbandonedCronRuns()).toBe(2);
		expect(await failAbandonedCronRuns()).toBe(0);
		expect(mocks.record.mock.calls).toEqual([
			["cron", "failure"],
			["cron_attempt", "failure"],
			["cron", "failure"],
			["cron_attempt", "failure"],
		]);
	});
	test.each([1, 3])(
		"queue delivery attempt %s retries or dead-letters",
		async (attempt) => {
			mocks.fetch.mockRejectedValue(new Error("network"));
			await processQueueMessage({
				id: "operation",
				createdAt: new Date(),
				deploymentHost: "local.test",
				attempt,
				maxAttempts: 3,
			} as Parameters<typeof processQueueMessage>[0]);
			expect(mocks.record.mock.calls).toEqual(
				attempt === 3
					? [
							["queue_attempt", "failure"],
							["queue", "failure"],
						]
					: [["queue_attempt", "failure"]],
			);
		},
	);
	test("missing queue host is a terminal failure", async () => {
		await processQueueMessage({
			id: "operation",
			createdAt: new Date(),
			deploymentHost: null,
			attempt: 1,
		} as Parameters<typeof processQueueMessage>[0]);
		expect(mocks.record.mock.calls).toEqual([
			["queue_attempt", "failure"],
			["queue", "failure"],
		]);
	});
	test("workflow handler failure is an attempt and guarded final failure", async () => {
		mocks.fetch.mockResolvedValue(
			Response.json({ success: false, error: "handler failure" }),
		);
		await processWorkflowExecution({
			id: "operation",
			deploymentHost: "local.test",
		} as Parameters<typeof processWorkflowExecution>[0]);
		expect(mocks.record.mock.calls).toEqual([
			["workflow_attempt", "failure"],
			["workflow", "failure"],
		]);
	});
	test("a workflow handler failure is logged without the broker's stack", async () => {
		mocks.returning.mockResolvedValue([
			{
				id: "operation",
				workflowId: "workflow",
				workflowName: "orders",
				sourceProjectId: "project",
				traceId: "trace",
			},
		]);
		mocks.fetch.mockResolvedValue(
			Response.json({ success: false, error: "handler failure" }),
		);
		await processWorkflowExecution({
			id: "operation",
			deploymentHost: "local.test",
		} as Parameters<typeof processWorkflowExecution>[0]);
		expect(mocks.failure).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				source: "workflow",
				subject: "orders",
				error: "handler failure",
				traceId: "trace",
			}),
		);
	});
	test.each([
		[
			"a workflow that threw",
			() =>
				Response.json(
					{ success: false, error: "Error: boom\n    at run (index.js:1:1)" },
					{ status: 500 },
				),
			"warn",
		],
		[
			"a failure reported with a 200",
			() => Response.json({ success: false, error: "boom" }),
			"warn",
		],
		[
			"a handler crash",
			() => new Response("Internal Server Error", { status: 500 }),
			"error",
		],
		[
			"JSON that is not a workflow result",
			() => Response.json({ error: "boom" }, { status: 500 }),
			"error",
		],
		["an unreadable success", () => new Response("<html>"), "error"],
	] as const)("%s is logged at the right level", async (_, reply, level) => {
		mocks.returning.mockResolvedValue([
			{
				id: "operation",
				workflowId: "workflow",
				workflowName: "orders",
				sourceProjectId: "project",
				traceId: "trace",
			},
		]);
		mocks.fetch.mockResolvedValue(reply());
		await processWorkflowExecution({
			id: "operation",
			deploymentHost: "local.test",
		} as Parameters<typeof processWorkflowExecution>[0]);
		expect(logger[level]).toHaveBeenCalledExactlyOnceWith(
			expect.any(String),
			expect.objectContaining({ executionId: "operation" }),
		);
		expect(logger[level === "warn" ? "error" : "warn"]).not.toHaveBeenCalled();
		// Either way the run fails and the project hears about it.
		expect(mocks.set).toHaveBeenCalledWith(
			expect.objectContaining({ status: "failed" }),
		);
		expect(mocks.failure).toHaveBeenCalledTimes(1);
	});
	test("a persistent gateway error stays a broker error", async () => {
		vi.useFakeTimers();
		try {
			mocks.fetch.mockImplementation(async () =>
				Response.json({ success: false, error: "down" }, { status: 503 }),
			);
			const run = processWorkflowExecution({
				id: "operation",
				deploymentHost: "local.test",
			} as Parameters<typeof processWorkflowExecution>[0]);
			await vi.runAllTimersAsync();
			await run;
		} finally {
			vi.useRealTimers();
		}
		expect(mocks.fetch).toHaveBeenCalledTimes(4);
		expect(logger.error).toHaveBeenCalledTimes(1);
	});
	test("cancelled workflow is not dispatched or counted", async () => {
		mocks.returning.mockResolvedValue([]);
		await processWorkflowExecution({
			id: "operation",
			deploymentHost: "local.test",
		} as Parameters<typeof processWorkflowExecution>[0]);
		expect(mocks.fetch).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
	});
	test.each([
		"cron_poll",
		"workflow_poll",
		"queue_poll",
		"timer_poll",
	] as const)("%s records empty success and rethrows errors", async (kind) => {
		await expect(
			measureBrokerPoll(kind, async () => undefined),
		).resolves.toBeUndefined();
		const error = new Error("database unavailable");
		await expect(
			measureBrokerPoll(kind, async () => {
				throw error;
			}),
		).rejects.toBe(error);
		expect(mocks.record.mock.calls).toEqual([
			[kind, "success"],
			[kind, "failure"],
		]);
	});
}
describe("broker operation metrics", registerOperationMetricsTests);
