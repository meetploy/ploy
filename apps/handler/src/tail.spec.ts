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
			source: "dispatcher",
			workflowStep: {
				workflowExecutionId: "exec_123",
				stepName: "fetchOrders",
				stepIndex: 2,
				attempt: 1,
				maxRetries: 3,
			},
		});
	});

	it("strips the [__worker__] tag and per-line prefix from captured logs", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		const event: TraceEvent = {
			logs: [
				{
					level: "log",
					message: ["[__worker__]", "[models]", "loaded 194 entries"],
					timestamp: Date.now(),
				},
				{
					level: "log",
					message: ["[__worker__] direct stdout write\n"],
					timestamp: Date.now(),
				},
			],
			event: {
				request: {
					url: "https://example.ploy.dev/_ploy/cron/trigger",
					method: "POST",
					headers: {},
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
					message: unknown[];
					metadata?: { source?: string };
				}>;
			};
		};

		expect(body.event.logs[0]?.message).toEqual([
			"[models]",
			"loaded 194 entries",
		]);
		expect(body.event.logs[1]?.message).toEqual(["direct stdout write\n"]);
		expect(body.event.logs[0]?.metadata?.source).toBe("dispatcher");
		expect(body.event.logs[1]?.metadata?.source).toBe("dispatcher");
	});
});

describe("handler tail request log deduplication", () => {
	const requestEvent = (scriptName?: string): TraceEvent => ({
		logs: [
			{
				level: "log",
				message: ["hello"],
				timestamp: Date.now(),
			},
		],
		event: {
			request: {
				url: "https://example.ploy.dev/some/path",
				method: "GET",
				headers: {
					"X-Trace-Id": "trace_dedup",
				},
			},
			response: {
				status: 200,
			},
		},
		...(scriptName ? { scriptName } : {}),
	});

	it("ingests the request log from the dispatcher event", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		await tailHandler.tail([requestEvent("main")], {
			internal: { fetch: fetchMock },
		});

		const urls = fetchMock.mock.calls.map((call) => call[0] as string);
		expect(urls).toContain("http://internal/logs/ingest");
		expect(urls).toContain("http://internal/requests/ingest");
	});

	it("skips the request log for user worker events but still ingests logs", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		await tailHandler.tail([requestEvent("d-project123-deployment456")], {
			internal: { fetch: fetchMock },
		});

		const urls = fetchMock.mock.calls.map((call) => call[0] as string);
		expect(urls).toContain("http://internal/logs/ingest");
		expect(urls).not.toContain("http://internal/requests/ingest");
	});

	it("skips the log ingest for an event without logs", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		await tailHandler.tail([{ ...requestEvent("main"), logs: [] }], {
			internal: { fetch: fetchMock },
		});

		const urls = fetchMock.mock.calls.map((call) => call[0] as string);
		expect(urls).not.toContain("http://internal/logs/ingest");
		expect(urls).toContain("http://internal/requests/ingest");
	});

	it("ingests exceptions from an event without console logs", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		await tailHandler.tail(
			[
				{
					...requestEvent("main"),
					logs: [],
					exceptions: [
						{ name: "Error", message: "boom", timestamp: Date.now() },
					],
				},
			],
			{ internal: { fetch: fetchMock } },
		);

		const urls = fetchMock.mock.calls.map((call) => call[0] as string);
		expect(urls).toContain("http://internal/logs/ingest");
	});

	it("logs why a user worker stopped at its CPU limit", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		await tailHandler.tail(
			[
				{
					...requestEvent("d-project123-deployment456"),
					logs: [],
					outcome: "exceededCpu",
					cpuTime: 1003,
				},
			],
			{ internal: { fetch: fetchMock } },
		);

		const call = fetchMock.mock.calls.find(
			(c) => c[0] === "http://internal/logs/ingest",
		);
		const body = JSON.parse((call?.[1] as RequestInit).body as string) as {
			event: { logs: { level: string; message: string[] }[] };
		};
		expect(body.event.logs).toEqual([
			expect.objectContaining({
				level: "error",
				message: [
					expect.stringContaining(
						"exceeded its CPU time limit and was stopped after 1003 ms",
					),
				],
			}),
		]);
	});

	it("bounds both internal ingest calls with a timeout signal", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		await tailHandler.tail([requestEvent("main")], {
			internal: { fetch: fetchMock },
		});

		expect(fetchMock).toHaveBeenCalledTimes(2);
		for (const [, init] of fetchMock.mock.calls) {
			expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
		}

		const logsCall = fetchMock.mock.calls.find(
			(call) => call[0] === "http://internal/logs/ingest",
		);
		const body = JSON.parse(String((logsCall?.[1] as RequestInit).body)) as {
			event: { logs: Array<{ message: unknown[] }>; event: unknown };
		};
		expect(body.event.logs[0]?.message).toEqual(["hello"]);
		expect(body.event.event).toEqual(requestEvent("main").event);
	});

	it("forwards body sizes and the response content type to the request log", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));
		const event = requestEvent("main");

		await tailHandler.tail(
			[
				{
					...event,
					event: {
						request: { ...event.event?.request, bodySize: 512 } as NonNullable<
							NonNullable<TraceEvent["event"]>["request"]
						>,
						response: {
							status: 200,
							bodySize: 18_432,
							contentType: "text/html; charset=utf-8",
						},
					},
				},
			],
			{ internal: { fetch: fetchMock } },
		);

		const requestCall = fetchMock.mock.calls.find(
			(call) => call[0] === "http://internal/requests/ingest",
		);
		const body = JSON.parse(String((requestCall?.[1] as RequestInit).body)) as {
			requestSize?: number;
			responseSize?: number;
			responseContentType?: string;
		};
		expect(body.requestSize).toBe(512);
		expect(body.responseSize).toBe(18_432);
		expect(body.responseContentType).toBe("text/html; charset=utf-8");
	});

	it("ingests the request log when scriptName is missing", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		await tailHandler.tail([requestEvent()], {
			internal: { fetch: fetchMock },
		});

		const urls = fetchMock.mock.calls.map((call) => call[0] as string);
		expect(urls).toContain("http://internal/requests/ingest");
	});
});

describe("trusted request diagnostics", () => {
	it("observes ingestion errors and preserves native dispatcher ownership", async () => {
		const failure = vi.spyOn(console, "error").mockImplementation(() => {});
		const fetch = vi
			.fn()
			.mockResolvedValue(new Response("unavailable", { status: 500 }));
		const requestId = crypto.randomUUID();
		await tailHandler.tail(
			[
				{
					scriptName: null,
					logs: [
						{
							level: "info",
							timestamp: Date.now(),
							message: [
								{
									__ployRequestScope: {
										requestId,
										deploymentId: "fixture-deployment",
									},
								},
							],
						},
					],
					event: {
						request: {
							url: "https://fixture.ploy.dev/",
							method: "GET",
							headers: { "X-Request-Id": requestId },
						},
						response: { status: 500 },
					},
				},
			],
			{ internal: { fetch } },
		);
		expect(fetch).toHaveBeenCalledOnce();
		expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toMatchObject({
			deploymentId: "fixture-deployment",
			requestId,
		});
		expect(failure).toHaveBeenCalled();
		failure.mockRestore();
	});
});

it.each([false, true])(
	"correlates both telemetry endpoints when ingestion fails=%s",
	async (fails) => {
		const requestId = "338384dc-f3ce-4356-af5d-d967191aab5c";
		const fetch = fails
			? vi.fn().mockRejectedValue(new Error("ingestion unavailable"))
			: vi.fn().mockResolvedValue(new Response(null));
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await tailHandler.tail(
			[
				{
					scriptName: "main",
					event: {
						request: {
							url: "https://fixture.example/path",
							method: "GET",
							headers: { "X-Request-Id": requestId },
						},
						response: { status: 500 },
					},
					logs: [
						{ level: "error", message: ["fixture"], timestamp: Date.now() },
					],
				} as TraceEvent,
			],
			{ internal: { fetch } },
		);
		expect(fetch).toHaveBeenCalledTimes(2);
		for (const [, init] of fetch.mock.calls) {
			expect(
				new Headers((init as RequestInit).headers).get("X-Request-Id"),
			).toBe(requestId);
		}
		if (fails) {
			expect(log).toHaveBeenCalledTimes(2);
			for (const [, context] of log.mock.calls) {
				expect(context).toMatchObject({ request_id: requestId });
			}
		}
		log.mockRestore();
	},
);
