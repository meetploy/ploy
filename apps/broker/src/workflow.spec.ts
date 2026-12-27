import { beforeEach, describe, expect, it, vi } from "vitest";

import { TRACE_ID_HEADER } from "@meetploy/shared";

const dbMocks = vi.hoisted(() => ({
	insert: vi.fn(),
	values: vi.fn(),
	returning: vi.fn(),
}));

const requestLogMode = vi.hoisted(() => vi.fn(() => "full"));

vi.mock("@meetploy/db", () => ({
	db: {
		insert: dbMocks.insert,
	},
	tables: {
		workflowExecution: {},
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
		FAILED: "failed",
	},
	withQueryTags: (_tags: unknown, fn: () => unknown) => fn(),
}));

vi.mock("@meetploy/logger", () => {
	const logger = {
		debug: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
	};
	return {
		createLogger: () => logger,
		logger,
		requestLogMode,
	};
});

async function importWorkflowRoutes() {
	vi.resetModules();
	return await import("./routes/workflow.js");
}

async function importWorkflowPolling() {
	vi.resetModules();
	return await import("./workflow-polling.js");
}

describe("workflow trace propagation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		dbMocks.returning.mockResolvedValue([{ id: "exec_123" }]);
		dbMocks.values.mockReturnValue({
			returning: dbMocks.returning,
		});
		dbMocks.insert.mockReturnValue({
			values: dbMocks.values,
		});
	});

	it("persists the request trace ID when triggering a workflow", async () => {
		const { workflowRoutes } = await importWorkflowRoutes();

		const response = await workflowRoutes.request("/trigger", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				[TRACE_ID_HEADER]: "trace_from_request",
			},
			body: JSON.stringify({
				workflowId: "workflow_123",
				organizationId: "org_123",
				workflowName: "sync-orders",
				input: { orderId: "order_123" },
			}),
		});

		expect(response.status).toBe(200);
		expect(dbMocks.values).toHaveBeenCalledWith(
			expect.objectContaining({
				workflowId: "workflow_123",
				traceId: "trace_from_request",
			}),
		);
	});

	it("stores no trace ID while request logs are off", async () => {
		requestLogMode.mockReturnValueOnce("off");
		const { workflowRoutes } = await importWorkflowRoutes();

		const response = await workflowRoutes.request("/trigger", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				[TRACE_ID_HEADER]: "trace_from_request",
			},
			body: JSON.stringify({ input: {}, traceId: "trace_from_request" }),
		});

		expect(response.status).toBe(200);
		expect(dbMocks.values).toHaveBeenCalledWith(
			expect.objectContaining({ traceId: null }),
		);
	});

	it("reuses the persisted trace ID when building workflow execution headers", async () => {
		const { buildWorkflowExecutionHeaders } = await importWorkflowPolling();

		const headers = buildWorkflowExecutionHeaders({
			id: "exec_123",
			workflowId: "workflow_123",
			workflowName: "sync-orders",
			deploymentHost: "example.ploy.dev",
			sourceProjectId: "project_123",
			sourceDeploymentId: "deployment_123",
			traceId: "trace_from_request",
		});

		expect(headers).toEqual(
			expect.objectContaining({
				"X-Ploy-Workflow-Execute": "exec_123",
				"X-Ploy-Workflow-Id": "workflow_123",
				"X-Ploy-Workflow-Name": "sync-orders",
				"X-Ploy-Host": "example.ploy.dev",
				"X-Ploy-Project-Id": "project_123",
				"X-Ploy-Deployment-Id": "deployment_123",
				[TRACE_ID_HEADER]: "trace_from_request",
			}),
		);
	});
});
