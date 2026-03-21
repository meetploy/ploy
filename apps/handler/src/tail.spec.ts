import { describe, expect, it, vi } from "vitest";

import tailHandler from "./tail.js";

import type { TraceEvent } from "@meetploy/shared";

describe("handler tail workflow log ingestion", () => {
	it("ingests workflow execution console logs with workflow metadata and trace ID", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		const event: TraceEvent = {
			logs: [
				{
					level: "log",
					message: [
						"workflow log line",
						{
							__ployInternalLogMeta: {
								workflowStep: {
									workflowExecutionId: "exec_123",
									stepName: "fetchOrders",
									stepIndex: 2,
									attempt: 1,
									maxRetries: 3,
								},
							},
						},
					],
					timestamp: Date.now(),
				},
			],
			event: {
				request: {
					url: "http://ploy-handler.default.svc.cluster.local/_ploy/workflow/execute",
					method: "POST",
					headers: {
						"X-Ploy-Host": "example.ploy.dev",
						"X-Ploy-Workflow-Execute": "exec_123",
						"X-Ploy-Workflow-Id": "workflow_123",
						"X-Ploy-Workflow-Name": "sync-orders",
						"X-Trace-Id": "trace_123",
					},
				},
			},
		};

		await tailHandler.tail([event], {
			internal: {
				fetch: fetchMock,
			},
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledWith(
			"http://internal/logs/ingest",
			expect.any(Object),
		);

		const body = JSON.parse(
			String((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.body),
		) as {
			url: string;
			traceId: string;
			workflow: {
				workflowId: string;
				workflowExecutionId: string;
				workflowName: string;
			};
			event: {
				logs: Array<{
					message: unknown[];
					metadata?: {
						workflowStep?: {
							workflowExecutionId: string;
							stepName: string;
							stepIndex: number;
							attempt: number;
							maxRetries: number;
						};
					};
				}>;
			};
		};

		expect(body).toMatchObject({
			url: "https://example.ploy.dev/_ploy/workflow/execute",
			traceId: "trace_123",
			workflow: {
				workflowId: "workflow_123",
				workflowExecutionId: "exec_123",
				workflowName: "sync-orders",
			},
		});
		expect(body.event.logs[0]?.message).toEqual(["workflow log line"]);
		expect(body.event.logs[0]?.metadata).toEqual({
			workflowStep: {
				workflowExecutionId: "exec_123",
				stepName: "fetchOrders",
				stepIndex: 2,
				attempt: 1,
				maxRetries: 3,
			},
		});
	});

	it("marks worker-originated logs and tail exceptions as worker logs", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		const event: TraceEvent = {
			logs: [
				{
					level: "debug",
					message: ["[__worker__]", "user debug log", { value: 42 }],
					timestamp: Date.now(),
				},
				{
					level: "debug",
					message: ["injectBindings ready"],
					timestamp: Date.now(),
				},
				{
					level: "log",
					message: ["[__worker__]stdout line 1\n[__worker__] stdout line 2"],
					timestamp: Date.now(),
				},
			],
			exceptions: [
				{
					name: "Error",
					message: "boom",
					stack: "Error: boom\n    at worker.ts:1:1",
					timestamp: Date.now(),
				},
			],
			event: {
				request: {
					url: "https://example.ploy.dev/api/test",
					method: "GET",
					headers: {
						"X-Trace-Id": "trace_worker_123",
					},
				},
			},
		};

		await tailHandler.tail([event], {
			internal: {
				fetch: fetchMock,
			},
		});

		const body = JSON.parse(
			String((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.body),
		) as {
			event: {
				logs: Array<{
					level: string;
					message: unknown[];
					metadata?: {
						source?: string;
					};
				}>;
			};
		};

		expect(body.event.logs).toHaveLength(4);
		expect(body.event.logs[0]).toMatchObject({
			level: "debug",
			message: ["user debug log", { value: 42 }],
			metadata: {
				source: "worker",
			},
		});
		expect(body.event.logs[1]).toMatchObject({
			level: "debug",
			message: ["injectBindings ready"],
		});
		expect(body.event.logs[1]?.metadata).toBeUndefined();
		expect(body.event.logs[2]).toMatchObject({
			level: "log",
			message: ["stdout line 1\nstdout line 2"],
			metadata: {
				source: "worker",
			},
		});
		expect(body.event.logs[3]).toMatchObject({
			level: "error",
			metadata: {
				source: "worker",
			},
		});
	});
});
