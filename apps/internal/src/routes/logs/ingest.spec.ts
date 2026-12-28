import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";

const publishLiveLogEntry = vi.fn();
const resolveHostRequestLogs = vi.fn();
const SCOPE = {
	projectId: "project_1",
	organizationId: "organization_1",
	deploymentId: "deployment_123",
	keepsRequestLogs: true,
};

vi.mock("@/services/deployment-resolver.js", () => ({
	resolveHostRequestLogs,
}));

vi.mock("@meetploy/cache", async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...(actual as object),
		publishLiveLogEntry,
	};
});

vi.mock("@meetploy/logger", async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...(actual as object),
		logger: {
			error: vi.fn(),
			warn: vi.fn(),
		},
	};
});

describe("logs ingestion workflow metadata", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resolveHostRequestLogs.mockResolvedValue(SCOPE);
		publishLiveLogEntry.mockResolvedValue(undefined);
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
		expect(publishLiveLogEntry).toHaveBeenCalledWith(
			expect.objectContaining({
				deploymentId: "deployment_123",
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

		expect(publishLiveLogEntry).toHaveBeenCalledWith(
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

// What a handler sends that does not redact anything yet.
describe("log ingestion from an older handler", () => {
	const SECRET = "hunter2";
	const url = `https://user:${SECRET}@example.ploy.dev//login?email=${SECRET}&page=2&projectkey=${SECRET}`;

	const ingest = async () => {
		const { logsRoutes } = await import("./ingest.js");
		return await logsRoutes.request("/ingest", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				url,
				event: {
					event: {
						request: { url, method: "GET", headers: { referer: url } },
					},
					logs: [
						{
							id: "log_1",
							createdAt: "2026-10-29T00:00:00.000Z",
							level: "log",
							message: ["hello"],
							timestamp: 1,
						},
						{
							id: "log_2",
							createdAt: "2026-10-29T00:00:00.000Z",
							level: "error",
							message: ["TypeError", `Invalid URL: /x?token=${SECRET}`],
							metadata: {
								exception: {
									name: "TypeError",
									message: `Invalid URL: /x?token=${SECRET}`,
									hasStack: true,
								},
							},
							timestamp: 1,
						},
					],
				},
			}),
		});
	};

	beforeEach(() => {
		vi.clearAllMocks();
		publishLiveLogEntry.mockResolvedValue(undefined);
	});

	it("stores no value of a sensitive parameter", async () => {
		resolveHostRequestLogs.mockResolvedValue(SCOPE);
		expect((await ingest()).status).toBe(200);

		expect(JSON.stringify(publishLiveLogEntry.mock.calls)).not.toContain(
			SECRET,
		);
		expect(publishLiveLogEntry).toHaveBeenCalledWith(
			expect.objectContaining({
				deploymentId: "deployment_123",
				requestUrl:
					"https://example.ploy.dev//login?email=REDACTED&page=2&projectkey=REDACTED",
			}),
		);
		expect(resolveHostRequestLogs).toHaveBeenCalledWith("example.ploy.dev");
	});

	it("does not log a value when the lines cannot be stored", async () => {
		for (const error of [
			new Error("db down"),
			new HTTPException(503, { message: "unavailable" }),
			new HTTPException(404, { message: "Deployment not found" }),
		]) {
			resolveHostRequestLogs.mockRejectedValueOnce(error);
			expect((await ingest()).status).toBeGreaterThanOrEqual(400);
		}

		const calls = [
			...vi.mocked(logger.error).mock.calls,
			...vi.mocked(logger.warn).mock.calls,
		];
		expect(calls).toHaveLength(3);
		expect(JSON.stringify(calls)).not.toContain(SECRET);
	});
});
