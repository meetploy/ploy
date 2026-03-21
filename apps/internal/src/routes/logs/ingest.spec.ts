import { beforeEach, describe, expect, it, vi } from "vitest";

const insertLiveLog = vi.fn();
const deductOrganizationCredits = vi.fn();
const resolveDeployment = vi.fn();
const findFirst = vi.fn();

vi.mock("@/services/deployment-resolver.js", () => ({
	resolveDeployment,
}));

vi.mock("@meetploy/clickhouse", () => ({
	insertLiveLog,
}));

vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			deployment: {
				findFirst,
			},
		},
	},
	deductOrganizationCredits,
	LiveLogLevel: {
		LOG: "log",
		WARN: "warn",
		ERROR: "error",
		INFO: "info",
		DEBUG: "debug",
		TRACE: "trace",
	},
}));

vi.mock("@meetploy/logger", () => ({
	logger: {
		error: vi.fn(),
		warn: vi.fn(),
	},
}));

describe("logs ingestion workflow metadata", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resolveDeployment.mockResolvedValue({ deploymentId: "deployment_123" });
		insertLiveLog.mockResolvedValue(undefined);
		deductOrganizationCredits.mockResolvedValue(undefined);
		findFirst.mockResolvedValue({
			project: {
				id: "project_123",
				organizationId: "org_123",
			},
		});
	});

	it("preserves workflow context while attaching workflow step metadata", async () => {
		const { logsRoutes } = await import("./ingest.js");

		const response = await logsRoutes.request("/ingest", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				url: "https://example.ploy.dev/_ploy/workflow/execute",
				traceId: "trace_123",
				workflow: {
					workflowId: "workflow_123",
					workflowExecutionId: "exec_123",
					workflowName: "sync-orders",
				},
				event: {
					event: {
						request: {
							url: "https://example.ploy.dev/_ploy/workflow/execute",
							method: "POST",
							headers: {
								"user-agent": "vitest",
							},
						},
					},
					logs: [
						{
							id: "log_123",
							createdAt: new Date("2026-03-20T19:00:00.000Z").toISOString(),
							level: "info",
							message: ["Workflow step started"],
							metadata: {
								workflowStep: {
									workflowExecutionId: "exec_123",
									stepName: "fetchOrders",
									stepIndex: 2,
									attempt: 1,
									maxRetries: 3,
								},
							},
							timestamp: Date.parse("2026-03-20T19:00:00.000Z"),
						},
					],
				},
			}),
		});

		expect(response.status).toBe(200);
		expect(insertLiveLog).toHaveBeenCalledWith(
			expect.objectContaining({
				deploymentId: "deployment_123",
				projectId: "project_123",
				organizationId: "org_123",
				requestUrl: "https://example.ploy.dev/_ploy/workflow/execute",
				traceId: "trace_123",
				metadata: {
					headers: { "user-agent": "vitest" },
					workflow: {
						workflowId: "workflow_123",
						workflowExecutionId: "exec_123",
						workflowName: "sync-orders",
					},
					workflowStep: {
						workflowExecutionId: "exec_123",
						stepName: "fetchOrders",
						stepIndex: 2,
						attempt: 1,
						maxRetries: 3,
					},
				},
			}),
		);
		expect(deductOrganizationCredits).toHaveBeenCalledWith(
			"org_123",
			"0.00005",
		);
	});

	it("deep merges workflow metadata when a log already carries workflow fields", async () => {
		const { logsRoutes } = await import("./ingest.js");

		await logsRoutes.request("/ingest", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				url: "https://example.ploy.dev/_ploy/workflow/execute",
				workflow: {
					workflowId: "workflow_123",
					workflowExecutionId: "exec_123",
					workflowName: "sync-orders",
				},
				event: {
					logs: [
						{
							id: "log_456",
							createdAt: new Date("2026-03-20T19:00:01.000Z").toISOString(),
							level: "warn",
							message: ["Workflow step retry scheduled"],
							metadata: {
								workflow: {
									stepName: "fetchOrders",
									attempt: 2,
								},
							},
							timestamp: Date.parse("2026-03-20T19:00:01.000Z"),
						},
					],
				},
			}),
		});

		expect(insertLiveLog).toHaveBeenCalledWith(
			expect.objectContaining({
				metadata: {
					workflow: {
						workflowId: "workflow_123",
						workflowExecutionId: "exec_123",
						workflowName: "sync-orders",
						stepName: "fetchOrders",
						attempt: 2,
					},
				},
			}),
		);
	});
});
