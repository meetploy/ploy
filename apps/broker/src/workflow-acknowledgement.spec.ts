import { beforeEach, describe, expect, test, vi } from "vitest";

import { WORKFLOW_ACKNOWLEDGEMENT_PENDING } from "@meetploy/shared";

import { processWorkflowExecution } from "./workflow-polling.js";

const mocks = vi.hoisted(() => ({
	fetch: vi.fn(),
	update: vi.fn(),
	set: vi.fn(),
	where: vi.fn(),
	returning: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	RequestLogs: { FULL: "full", OFF: "off" },
	db: {
		update: mocks.update,
		query: { workflowStepExecution: { findMany: async () => [] } },
	},
	tables: {
		workflowExecution: { id: "id", status: "status" },
		workflowStepExecution: {},
		workflow: {},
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
	isDatabaseUnavailableError: () => false,
}));
vi.mock("@meetploy/tools", () => ({
	handlerInternalFetch: mocks.fetch,
	startPollingLoop: vi.fn(),
}));
vi.mock("@meetploy/instrumentation", () => ({
	runBackgroundTask: vi.fn(),
	recordPlatformOperation: vi.fn(),
}));
vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const execution = {
	id: "exec",
	workflowId: "workflow",
	workflowName: "test",
	deploymentHost: "local.test",
	input: {},
	traceId: null,
} as Parameters<typeof processWorkflowExecution>[0];
function registerAcknowledgementDispatchCases() {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.update.mockReturnValue({ set: mocks.set });
		mocks.set.mockReturnValue({ where: mocks.where });
		mocks.where.mockReturnValue({ returning: mocks.returning });
		mocks.returning.mockResolvedValue([{ id: execution.id }]);
		mocks.fetch.mockResolvedValue(
			Response.json(
				{ success: false, acknowledgementPending: true },
				{ status: 202 },
			),
		);
	});
	test("holds uncertain completion without failing or redispatching a durable invocation", async () => {
		await processWorkflowExecution(execution);
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
		expect(mocks.set).toHaveBeenCalledWith(
			expect.objectContaining({
				errorMessage: WORKFLOW_ACKNOWLEDGEMENT_PENDING,
				resumeAt: null,
			}),
		);
		expect(
			mocks.set.mock.calls.some(([value]) => value.status === "failed"),
		).toBe(false);
	});
	test("a failed hold write cannot mark a successful callback failed", async () => {
		mocks.set.mockImplementation((value) => {
			if (value.errorMessage === WORKFLOW_ACKNOWLEDGEMENT_PENDING) {
				throw new Error("database unavailable");
			}
			return { where: mocks.where };
		});
		await processWorkflowExecution(execution);
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
		expect(
			mocks.set.mock.calls.some(([value]) => value.status === "failed"),
		).toBe(false);
	});
}
describe(
	"workflow dispatch acknowledgement uncertainty",
	registerAcknowledgementDispatchCases,
);
