import { describe, expect, it, vi } from "vitest";

import { LOG_TRUNCATION_SUFFIX, MAX_LOG_FIELD_CHARS } from "@meetploy/shared";

import tailWorker, { exceptionLog, UserWorkerTail } from "./tail.js";
import {
	SCOPED_CALL_CHANNEL,
	USER_WORKER_ATTEMPT_MARKER,
	USER_WORKER_USAGE_WAIT_MS,
	workerUsageKey,
} from "./worker-usage.js";

import type { TraceEvent } from "@meetploy/shared";

type TailEnv = Parameters<typeof tailWorker.tail>[1];

/** The tail with an internal API that confirms the setting "full". */
const tailHandler = {
	fetch: tailWorker.fetch,
	tail: async (events: TraceEvent[], env: TailEnv) => {
		await tailWorker.tail(events, {
			...env,
			internal: {
				fetch: async (input, init) =>
					input === "http://internal/requests/setting"
						? Response.json({ scope: { requestLogs: "full" } })
						: await env.internal.fetch(input, init),
			},
		});
	},
};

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
						"X-Ploy-Trusted-Internal": "true",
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

		// The logs, and the invocation's request log so its CPU time is metered.
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock).toHaveBeenCalledWith(
			"http://internal/logs/ingest",
			expect.any(Object),
		);
		const requestLog = JSON.parse(
			String((fetchMock.mock.calls[1]?.[1] as RequestInit | undefined)?.body),
		) as { url: string; trigger?: string };
		expect(fetchMock.mock.calls[1]?.[0]).toBe(
			"http://internal/requests/ingest",
		);
		expect(requestLog.url).toBe(
			"https://example.ploy.dev/_ploy/workflow/execute",
		);
		expect(requestLog.trigger).toBe("workflow");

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

	it("marks an uncaught exception's log with the exception", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		await tailHandler.tail(
			[
				{
					...requestEvent("d-project123-deployment456"),
					logs: [],
					exceptions: [
						{
							name: "TypeError",
							message: "Cannot read properties of undefined (reading 'id')",
							stack: "    at readUser (index.js:4:10)",
							timestamp: Date.now(),
						},
					],
				},
			],
			{ internal: { fetch: fetchMock } },
		);

		const call = fetchMock.mock.calls.find(
			(c) => c[0] === "http://internal/logs/ingest",
		);
		const body = JSON.parse((call?.[1] as RequestInit).body as string) as {
			event: { logs: Record<string, unknown>[] };
		};
		expect(body.event.logs).toHaveLength(1);
		expect(body.event.logs[0]).not.toHaveProperty("exception");
		expect(body.event.logs[0]?.metadata).toEqual({
			source: "worker",
			exception: {
				name: "TypeError",
				message: "Cannot read properties of undefined (reading 'id')",
				hasStack: true,
			},
		});
	});

	it("records that a thrown non-Error has no stack", () => {
		expect(
			exceptionLog({ name: "Error", message: "undefined", timestamp: 1 }),
		).toEqual({
			level: "error",
			message: ["Error", "undefined"],
			timestamp: 1,
			exception: { name: "Error", message: "undefined", hasStack: false },
		});
	});

	it("caps an oversized exception message", () => {
		const log = exceptionLog({
			name: "Error",
			message: "m".repeat(MAX_LOG_FIELD_CHARS + 100),
			stack: "s".repeat(MAX_LOG_FIELD_CHARS + 100),
			timestamp: 1,
		});
		const [, message, stack] = log.message as string[];
		expect(message).toHaveLength(
			MAX_LOG_FIELD_CHARS + LOG_TRUNCATION_SUFFIX.length,
		);
		expect(stack).toHaveLength(
			MAX_LOG_FIELD_CHARS + LOG_TRUNCATION_SUFFIX.length,
		);
		expect(log.exception?.message.length).toBeLessThan(1100);
	});

	it("logs why a user worker stopped at its memory limit", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null));

		await tailHandler.tail(
			[
				{
					...requestEvent("d-project123-deployment456"),
					logs: [],
					outcome: "exceededMemory",
				},
			],
			{ internal: { fetch: fetchMock } },
		);

		const call = fetchMock.mock.calls.find(
			(c) => c[0] === "http://internal/logs/ingest",
		);
		const body = JSON.parse((call?.[1] as RequestInit).body as string) as {
			event: { logs: unknown[] };
		};
		expect(body.event.logs).toEqual([
			expect.objectContaining({
				level: "error",
				message: [
					"Worker exceeded its memory limit and was stopped. The next request starts it again. Look for data that is kept between requests, or read large bodies as a stream.",
				],
				metadata: { source: "worker", platform: "memoryLimit" },
			}),
		]);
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
				metadata: { source: "worker", platform: "cpuLimit" },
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

describe("joining user worker usage onto the request log", () => {
	const requestUrl = "https://fixture.ploy.dev/page";
	const projectId = "fixture-project";

	function dispatcherEvent(
		attemptId: string | undefined,
		overrides: Partial<TraceEvent> = {},
		headers: Record<string, string> = {},
	): TraceEvent {
		const requestId = crypto.randomUUID();
		return {
			scriptName: null,
			cpuTime: 2,
			wallTime: 900,
			outcome: "ok",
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
				...(attemptId
					? [
							{
								level: "info",
								timestamp: Date.now(),
								message: [
									{
										[USER_WORKER_ATTEMPT_MARKER]: workerUsageKey(
											projectId,
											attemptId,
										),
									},
								],
							},
						]
					: []),
			],
			event: {
				request: {
					url: requestUrl,
					method: "GET",
					headers: { "X-Request-Id": requestId, ...headers },
				},
				response: { status: 200 },
			},
			...overrides,
		};
	}

	function userWorkerEvent(
		attemptId: string,
		overrides: Partial<TraceEvent> = {},
	): TraceEvent {
		return {
			scriptName: null,
			cpuTime: 340,
			wallTime: 880,
			outcome: "ok",
			logs: [{ level: "log", message: ["rendered"], timestamp: Date.now() }],
			event: {
				request: {
					url: requestUrl,
					method: "GET",
					headers: {
						"X-Ploy-Attempt-Id": attemptId,
						"X-Ploy-Tenant": projectId,
					},
				},
				response: { status: 200 },
			},
			...overrides,
		};
	}

	function requestLogBodies(fetch: ReturnType<typeof vi.fn>) {
		return fetch.mock.calls
			.filter((call) => call[0] === "http://internal/requests/ingest")
			.map(
				(call) =>
					JSON.parse(String((call[1] as RequestInit).body)) as Record<
						string,
						unknown
					>,
			);
	}

	it("writes one request log carrying the user worker's CPU time", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		const attemptId = crypto.randomUUID();

		const env = {
			internal: { fetch },
			HANDLER_POD: "ploy-handler-shard-0-abc",
		};
		await UserWorkerTail.tail([userWorkerEvent(attemptId)], env);
		await tailHandler.tail([dispatcherEvent(attemptId)], env);

		const bodies = requestLogBodies(fetch);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toMatchObject({
			cpuTime: 340,
			wallTime: 900,
			outcome: "ok",
			statusCode: 200,
			deploymentId: "fixture-deployment",
			handlerPod: "ploy-handler-shard-0-abc",
		});
		const logs = fetch.mock.calls.filter(
			(call) => call[0] === "http://internal/logs/ingest",
		);
		expect(logs).toHaveLength(1);
		expect(String((logs[0]?.[1] as RequestInit).body)).toContain("rendered");
	});

	it("ignores usage a service-binding call reports under the caller's attempt ID", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		const attemptId = crypto.randomUUID();
		const serviceCall: TraceEvent = {
			scriptName: null,
			entrypoint: "PloyDeploymentService",
			cpuTime: 1,
			wallTime: 5,
			outcome: "ok",
			logs: [],
			event: {
				request: {
					url: "http://api.ploy.dev/inner",
					method: "GET",
					headers: { "X-Ploy-Attempt-Id": attemptId },
				},
				response: { status: 200 },
			},
		};

		const env = { internal: { fetch } };
		await UserWorkerTail.tail([userWorkerEvent(attemptId)], env);
		await tailHandler.tail([serviceCall, dispatcherEvent(attemptId)], env);

		expect(requestLogBodies(fetch)).toEqual([
			expect.objectContaining({ url: requestUrl, cpuTime: 340 }),
		]);
	});

	it("waits for a user worker event that arrives in a later batch", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		const attemptId = crypto.randomUUID();
		const env = { internal: { fetch } };

		const dispatcher = tailHandler.tail([dispatcherEvent(attemptId)], env);
		await UserWorkerTail.tail(
			[userWorkerEvent(attemptId, { outcome: "exceededCpu" })],
			env,
		);
		await dispatcher;

		expect(requestLogBodies(fetch)).toEqual([
			expect.objectContaining({ cpuTime: 340, outcome: "exceededCpu" }),
		]);
	});

	it("falls back to the dispatcher's CPU time when the user worker event never arrives", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const fetch = vi.fn().mockResolvedValue(new Response(null));

		const pending = tailHandler.tail([dispatcherEvent(crypto.randomUUID())], {
			internal: { fetch },
		});
		await vi.advanceTimersByTimeAsync(USER_WORKER_USAGE_WAIT_MS);
		await pending;

		expect(requestLogBodies(fetch)).toEqual([
			expect.objectContaining({ cpuTime: 2 }),
		]);
		expect(warn).toHaveBeenCalledWith(
			"[tail] User worker usage missing",
			expect.any(Object),
		);
		warn.mockRestore();
		vi.useRealTimers();
	});

	it("still logs a dispatcher request whose client sent X-Ploy-Attempt-Id", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));

		await tailHandler.tail(
			[
				dispatcherEvent(
					undefined,
					{},
					{
						"X-Ploy-Attempt-Id": crypto.randomUUID(),
					},
				),
			],
			{ internal: { fetch } },
		);

		expect(requestLogBodies(fetch)).toEqual([
			expect.objectContaining({ cpuTime: 2 }),
		]);
	});

	/** A call to a platform service, whose headers the worker wrote. */
	const scopedCall = (attemptId: string, callerProjectId: string) =>
		userWorkerEvent(attemptId, {
			entrypoint: "PloyScopedService",
			cpuTime: 5,
			logs: [],
			diagnosticsChannelEvents: [
				{
					channel: SCOPED_CALL_CHANNEL,
					message: { projectId: callerProjectId },
				},
			],
		});

	it("adds the CPU time of the worker's own calls to platform services", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		const attemptId = crypto.randomUUID();
		const env = { internal: { fetch } };

		await tailHandler.tail([scopedCall(attemptId, projectId)], env);
		await UserWorkerTail.tail([userWorkerEvent(attemptId)], env);
		await tailHandler.tail([dispatcherEvent(attemptId)], env);

		expect(requestLogBodies(fetch)).toEqual([
			expect.objectContaining({ cpuTime: 345 }),
		]);
	});

	it("adds nothing for a call of another project's worker", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		const attemptId = crypto.randomUUID();
		const env = { internal: { fetch } };

		await tailHandler.tail([scopedCall(attemptId, "another-project")], env);
		await UserWorkerTail.tail([userWorkerEvent(attemptId)], env);
		await tailHandler.tail([dispatcherEvent(attemptId)], env);

		expect(requestLogBodies(fetch)).toEqual([
			expect.objectContaining({ cpuTime: 340 }),
		]);
	});

	it("records no request for the host a worker names in such a call", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		const headersOfCalls: Record<string, string>[] = [
			{ "X-Ploy-Host": "another.ploy.dev" },
			// As the primary handler sees it, before it knows the host's project.
			{
				"X-Ploy-Host": "another.ploy.dev",
				"X-Ploy-Asset-Fetch": "fixture-deployment",
				"X-Ploy-Asset-Project": projectId,
			},
		];
		for (const headers of headersOfCalls) {
			await tailHandler.tail(
				[
					{
						...scopedCall("unused", projectId),
						entrypoint:
							"X-Ploy-Asset-Fetch" in headers ? undefined : "PloyScopedService",
						event: { request: { url: requestUrl, method: "GET", headers } },
					},
				],
				{ internal: { fetch } },
			);
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	const assetFetch = {
		"X-Ploy-Trusted-Internal": "true",
		"X-Ploy-Asset-Fetch": "fixture-deployment",
	};

	it("does not log a worker's ASSETS fetch as a second request", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await tailHandler.tail([dispatcherEvent(undefined, {}, assetFetch)], {
			internal: { fetch },
		});
		expect(requestLogBodies(fetch)).toEqual([]);
	});

	it("logs a request whose asset-fetch header lacks the trusted marker", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await tailHandler.tail(
			[
				dispatcherEvent(
					undefined,
					{},
					{ "X-Ploy-Asset-Fetch": "fixture-deployment" },
				),
			],
			{ internal: { fetch } },
		);
		expect(requestLogBodies(fetch)).toHaveLength(1);
	});

	it("logs an ASSETS fetch that ran a worker, with its CPU time", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		const attemptId = crypto.randomUUID();
		const env = { internal: { fetch } };
		await UserWorkerTail.tail([userWorkerEvent(attemptId)], env);
		await tailHandler.tail([dispatcherEvent(attemptId, {}, assetFetch)], env);
		expect(requestLogBodies(fetch)).toEqual([
			expect.objectContaining({ cpuTime: 340 }),
		]);
	});
});

describe("lines of a user worker", () => {
	const requestId = crypto.randomUUID();
	const stepOf = (workflowExecutionId: string) => ({
		__ployInternalLogMeta: {
			workflowStep: {
				workflowExecutionId,
				stepName: "step",
				stepIndex: 0,
				attempt: 1,
				maxRetries: 0,
			},
		},
	});
	const eventWith = (message: unknown, headers = {}): TraceEvent => ({
		scriptName: null,
		logs: [
			{ level: "error", message: ["own", message], timestamp: Date.now() },
		],
		event: {
			request: {
				url: "https://own.ploy.dev/",
				method: "GET",
				headers: { "X-Request-Id": requestId, ...headers },
			},
			response: { status: 200 },
		},
	});
	const ingested = async (event: TraceEvent) => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await UserWorkerTail.tail([event], { internal: { fetch } });
		return fetch.mock.calls.map((call) => ({
			to: call[0] as string,
			body: JSON.parse(String((call[1] as RequestInit).body)) as {
				url: string;
				deploymentId?: string;
				event: { logs: { message: unknown[]; metadata: unknown }[] };
			},
		}));
	};

	it.each([
		[{ __ployRequestScope: { requestId, deploymentId: "another" } }],
		[{ __ployRequestScope: null }],
		[{ __ployRequestScope: "text" }],
		[{ [USER_WORKER_ATTEMPT_MARKER]: "another/attempt" }],
		[
			{
				__ployServiceCall: {
					requestId,
					deploymentId: "another",
					host: "another.ploy.dev",
					callerDeploymentId: "another",
				},
			},
		],
		[stepOf("another-run")],
		[{ __ployInternalLogMeta: null }],
	])("are stored as they are: %j", async (message) => {
		for (const headers of [{}, { "X-Ploy-Attempt-Id": "attempt" }]) {
			const calls = await ingested(eventWith(message, headers));
			expect(calls).toHaveLength(1);
			expect(calls[0]).toMatchObject({
				to: "http://internal/logs/ingest",
				body: { url: "https://own.ploy.dev/" },
			});
			expect(calls[0].body.deploymentId).toBeUndefined();
			expect(calls[0].body.event.logs).toEqual([
				expect.objectContaining({
					message: ["own", message],
					metadata: { source: "worker" },
				}),
			]);
		}
	});

	it("belong to a workflow step only in the run the handler dispatched", async () => {
		const headers = { "X-Ploy-Workflow-Execute": "own-run" };
		const [own] = await ingested(eventWith(stepOf("own-run"), headers));
		expect(own.body.event.logs[0]).toMatchObject({
			message: ["own"],
			metadata: { workflowStep: { workflowExecutionId: "own-run" } },
		});
		const [another] = await ingested(eventWith(stepOf("another-run"), headers));
		expect(another.body.event.logs[0]).toMatchObject({
			message: ["own", stepOf("another-run")],
			metadata: { source: "worker" },
		});
	});
});

describe("internal invocations dialed on a pod IP", () => {
	it("logs a cron trigger whose raw URL is the handler pod's IP", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		const event: TraceEvent = {
			scriptName: null,
			cpuTime: 12,
			wallTime: 40,
			outcome: "ok",
			logs: [],
			event: {
				request: {
					url: "http://10.64.1.212:8081/_ploy/cron/trigger",
					method: "POST",
					headers: {
						"X-Ploy-Host": "granite.meetploy.app",
						"X-Ploy-Trusted-Internal": "1",
					},
				},
				response: { status: 200 },
			},
		};

		await tailHandler.tail([event], { internal: { fetch } });

		const calls = fetch.mock.calls.filter(
			(call) => call[0] === "http://internal/requests/ingest",
		);
		expect(calls).toHaveLength(1);
		expect(
			JSON.parse(String((calls[0]?.[1] as RequestInit).body)),
		).toMatchObject({
			url: "https://granite.meetploy.app/_ploy/cron/trigger",
			cpuTime: 12,
		});
	});

	it.each([
		["x-ploy-cron-trigger", "true", "cron"],
		["x-ploy-queue-message", "msg_1", "queue"],
		["x-ploy-timer-fire", "true", "timer"],
	])("marks a request carrying %s as a %s job", async (header, value, kind) => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await tailHandler.tail(
			[
				{
					scriptName: null,
					logs: [],
					event: {
						request: {
							url: "http://10.64.1.212:8081/_ploy/job",
							method: "POST",
							headers: {
								"x-ploy-host": "granite.meetploy.app",
								"x-ploy-trusted-internal": "true",
								[header]: value,
							},
						},
						response: { status: 200 },
					},
				},
			],
			{ internal: { fetch } },
		);

		const body = JSON.parse(
			String((fetch.mock.calls[0]?.[1] as RequestInit).body),
		) as Record<string, unknown>;
		expect(body.trigger).toBe(kind);
	});

	it("does not mark a job header without the trusted marker", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await tailHandler.tail(
			[
				{
					scriptName: null,
					logs: [],
					event: {
						request: {
							url: "https://granite.meetploy.app/_ploy/cron/trigger",
							method: "POST",
							headers: { "x-ploy-cron-trigger": "true" },
						},
						response: { status: 200 },
					},
				},
			],
			{ internal: { fetch } },
		);

		const body = JSON.parse(
			String((fetch.mock.calls[0]?.[1] as RequestInit).body),
		) as Record<string, unknown>;
		expect(body).not.toHaveProperty("trigger");
	});

	it("still skips a direct request to the pod IP without X-Ploy-Host", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await tailHandler.tail(
			[
				{
					scriptName: null,
					logs: [],
					event: {
						request: {
							url: "http://10.64.1.212:8080/",
							method: "GET",
							headers: { Host: "10.64.1.212:8080" },
						},
						response: { status: 200 },
					},
				},
			],
			{ internal: { fetch } },
		);
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("service-binding calls", () => {
	const requestId = "0b6f4b52-8d1e-4d5f-9a39-0c6f6f5b7c11";
	const serviceCallEvent = (logs: TraceEvent["logs"]): TraceEvent => ({
		scriptName: null,
		entrypoint: "PloyDeploymentService",
		cpuTime: 3,
		wallTime: 9,
		outcome: "ok",
		logs,
		event: {
			request: {
				url: "http://api.ploy.dev/inner",
				method: "GET",
				// Written by the calling worker, so none of these may be trusted.
				headers: {
					"X-Ploy-Host": "victim.ploy.dev",
					"X-Ploy-Workflow-Execute": "exec_forged",
					"X-Request-Id": "5d3c1f8e-2a4b-4c6d-8e9f-0a1b2c3d4e5f",
				},
			},
			response: { status: 200 },
		},
	});
	const marker = (): NonNullable<TraceEvent["logs"]>[number] => ({
		level: "info",
		message: [
			{
				__ployServiceCall: {
					requestId,
					deploymentId: "target-deployment",
					host: "api.ploy.dev",
					callerDeploymentId: "caller-deployment",
				},
			},
		],
		timestamp: Date.now(),
	});

	it("logs the call as internal under the pinned target", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await tailHandler.tail(
			[
				serviceCallEvent([
					marker(),
					{
						level: "info",
						message: [
							{
								__ployRequestScope: {
									requestId,
									deploymentId: "target-deployment",
								},
							},
						],
						timestamp: Date.now(),
					},
				]),
			],
			{ internal: { fetch } },
		);

		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls[0]?.[0]).toBe("http://internal/requests/ingest");
		const init = fetch.mock.calls[0]?.[1] as RequestInit;
		expect((init.headers as Record<string, string>)["X-Request-Id"]).toBe(
			requestId,
		);
		expect(JSON.parse(String(init.body))).toMatchObject({
			url: "https://api.ploy.dev/inner",
			requestId,
			deploymentId: "target-deployment",
			callerDeploymentId: "caller-deployment",
		});
		expect(JSON.parse(String(init.body))).not.toHaveProperty("trigger");
	});

	it("drops a service entrypoint event without the handler's marker", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await tailHandler.tail([serviceCallEvent([])], { internal: { fetch } });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("drops an event whose service marker did not come from the service entrypoint", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await tailHandler.tail(
			[
				{
					scriptName: null,
					logs: [marker()],
					event: {
						request: {
							url: "https://api.ploy.dev/inner",
							method: "GET",
							headers: {},
						},
						response: { status: 200 },
					},
				},
			],
			{ internal: { fetch } },
		);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("stores the headers the handler served, not the ones the caller forged", async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await tailHandler.tail([serviceCallEvent([marker()])], {
			internal: { fetch },
		});
		const body = JSON.parse(
			String((fetch.mock.calls[0]?.[1] as RequestInit).body),
		) as { headers: Record<string, string> };
		expect(body.headers).toEqual({
			"X-Request-Id": requestId,
			"X-Ploy-Host": "api.ploy.dev",
		});
	});
});

describe("values of sensitive parameters in addresses", () => {
	const SECRET = "hunter2";
	const query = `?page=2&email=${SECRET}%40b.test&projectkey=${SECRET}&next=${encodeURIComponent(`/cb?token=${SECRET}`)}`;
	const redactedQuery = `?page=2&email=REDACTED&projectkey=REDACTED&next=${encodeURIComponent("/cb?token=REDACTED")}`;

	const tail = async (event: TraceEvent) => {
		const fetch = vi.fn().mockResolvedValue(new Response(null));
		await tailHandler.tail([event], { internal: { fetch } });
		return new Map(
			fetch.mock.calls.map(([url, init]) => [
				String(url),
				String((init as RequestInit).body),
			]),
		);
	};

	it("leave the handler neither with the request log nor with the log lines", async () => {
		const bodies = await tail({
			scriptName: "main",
			logs: [{ level: "log", message: ["hello"], timestamp: 1 }],
			event: {
				request: {
					url: `https://user:${SECRET}@app.example.test//login${query}`,
					method: "GET",
					headers: {
						Referer: `https://app.example.test/reset${query}#${SECRET}`,
						"X-Original-Url": `/login${query}`,
						"User-Agent": "Mozilla/5.0 (+https://bot.example.test/?about)",
					},
				},
				response: { status: 200 },
			},
		});

		expect([...bodies.keys()].sort()).toEqual([
			"http://internal/logs/ingest",
			"http://internal/requests/ingest",
		]);
		for (const body of bodies.values()) {
			expect(body).not.toContain(SECRET);
			expect(JSON.parse(body)).toMatchObject({
				url: `https://app.example.test//login${redactedQuery}`,
			});
		}
		expect(
			JSON.parse(bodies.get("http://internal/requests/ingest") ?? ""),
		).toMatchObject({
			origin: "https://app.example.test/reset",
			headers: {
				Referer: "https://app.example.test/reset",
				"X-Original-Url": "/login",
				"User-Agent": "Mozilla/5.0 (+https://bot.example.test/?about)",
			},
		});
	});

	it.each([
		["/callback", "code=hunter2&state=s1", "code=REDACTED&state=s1"],
		[
			"/api/auth/callback/github",
			"state=s1&code=hunter2",
			"state=s1&code=REDACTED",
		],
		[
			"/verify-email",
			"email=hunter2%40b.test&code=hunter2&token=hunter2",
			"email=REDACTED&code=REDACTED&token=REDACTED",
		],
	])("are hidden on %s", async (path, sent, stored) => {
		const bodies = await tail({
			scriptName: "main",
			logs: [{ level: "log", message: ["hello"], timestamp: 1 }],
			event: {
				request: {
					url: `https://app.example.test${path}?${sent}`,
					method: "GET",
					headers: { Referer: `https://app.example.test${path}?${sent}` },
				},
				response: { status: 200 },
			},
		});

		expect(bodies.size).toBe(2);
		for (const body of bodies.values()) {
			expect(body).not.toContain(SECRET);
			expect(JSON.parse(body)).toMatchObject({
				url: `https://app.example.test${path}?${stored}`,
			});
		}
		expect(
			JSON.parse(bodies.get("http://internal/requests/ingest") ?? ""),
		).toMatchObject({ origin: `https://app.example.test${path}` });
	});

	it("do not leave the handler with the logs of a user worker", async () => {
		const bodies = await tail({
			scriptName: "d-project-deployment",
			logs: [
				{
					level: "error",
					message: [
						"[__worker__]",
						"Unhandled rejection:",
						`TypeError: Invalid URL: /login${query}`,
					],
					timestamp: 1,
				},
			],
			exceptions: [
				{
					name: "TypeError",
					message: `Invalid URL: /login${query}`,
					stack: `    at fetch (/x?token=${SECRET}:1:2)`,
					timestamp: 1,
				},
			],
			event: {
				request: {
					url: `https://app.example.test/login${query}`,
					method: "GET",
					headers: { "X-Ploy-Attempt-Id": "attempt" },
				},
			},
		});

		expect([...bodies.keys()]).toEqual(["http://internal/logs/ingest"]);
		expect([...bodies.values()].join()).not.toContain(SECRET);
	});
});

describe("request logs off", () => {
	const requestId = "0b6f4b52-8d1e-4d5f-9a39-0c6f6f5b7c11";
	const VISITOR = "203.0.113.77";
	const caller = [VISITOR, "SecretBrowser", "secret", requestId, "trace-1"];

	/** A request that carries the visitor's address in one place or in both. */
	function event(
		requestLogs: string | undefined,
		address: { cf?: string; header?: string } = {
			cf: VISITOR,
			header: VISITOR,
		},
	): TraceEvent {
		return {
			scriptName: null,
			cpuTime: 12.5,
			wallTime: 900,
			outcome: "ok",
			eventTimestamp: Date.parse("2026-12-25T10:20:30.456Z"),
			logs: [
				{
					level: "info",
					timestamp: Date.now(),
					message: [
						{
							__ployRequestScope: {
								requestId,
								deploymentId: "fixture-deployment",
								projectId: "fixture-project",
								organizationId: "fixture-organization",
								requestLogs,
							},
						},
					],
				},
			],
			event: {
				request: {
					url: "https://fixture.ploy.dev/secret?secret",
					method: "GET",
					bodySize: 100,
					cf: { clientIp: address.cf },
					headers: {
						"X-Request-Id": requestId,
						"X-Trace-Id": "trace-1",
						"User-Agent": "SecretBrowser",
						Referer: "https://secret.example.test/",
						...(address.header ? { "X-Real-IP": address.header } : {}),
					},
				},
				response: { status: 200, bodySize: 200 },
			},
		};
	}

	/** Runs the tail and returns every call to the internal API. */
	async function sent(
		of: TraceEvent,
		setting: () => Response = () => new Response(null, { status: 503 }),
	) {
		const fetch = vi.fn(async (url: string | Request, _init?: RequestInit) =>
			url === "http://internal/requests/setting"
				? setting()
				: new Response(null),
		);
		await tailWorker.tail([of], { internal: { fetch } });
		return fetch.mock.calls.map(([url, init]) => ({
			path: String(url).replace("http://internal", ""),
			all: JSON.stringify([url, init]),
			body: JSON.parse(String(init?.body)) as Record<string, unknown>,
		}));
	}

	const expectNoCaller = (calls: { all: string }[]) => {
		for (const { all } of calls) {
			for (const value of caller) {
				expect(all).not.toContain(value);
			}
		}
	};

	it.each([
		["in both places", { cf: VISITOR, header: VISITOR }],
		["in the runtime's field only", { cf: VISITOR }],
		["in the header only", { header: VISITOR }],
	])("sends no address when it is %s", async (_, address) => {
		// Shows that the event does carry it.
		const [full] = await sent(event("full", address));
		expect(full.all).toContain(VISITOR);

		const calls = await sent(event("off", address));
		expect(calls.map((call) => call.path)).toEqual(["/requests/count"]);
		expectNoCaller(calls);
	});

	it.each([
		["the app", { "X-Ploy-Request-Logs": "off" }, "said", { file: "/secret" }],
		["the handler", undefined, "said"],
	] as const)(
		"keeps a line of %s with its exact time and nothing about the request",
		async (_, headers, ...message) => {
			const at = Date.parse("2026-12-25T10:20:30.789Z");
			const line = event("off");
			line.logs = [
				...(headers ? [] : (line.logs ?? [])),
				{
					level: "error",
					timestamp: at,
					message: ["said", { file: "/secret" }],
				},
			];
			const fetch = vi.fn().mockResolvedValue(new Response(null));
			Object.assign(line.event?.request?.headers ?? {}, headers);
			await (headers ? UserWorkerTail : tailWorker).tail([line], {
				internal: { fetch },
			});

			const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
			expect(url).toBe("http://internal/logs/ingest");
			const body = JSON.parse(String(init.body)) as {
				url: string;
				event: { logs: { timestamp: number; message: unknown[] }[] };
			};
			expect(body).not.toHaveProperty("traceId");
			expect(body.url).toBe("https://fixture.ploy.dev/");
			expect(Object.keys(body.event)).toEqual(["logs"]);
			expect(body.event.logs.at(-1)).toMatchObject({ timestamp: at, message });
			expect(JSON.stringify([url, init])).not.toContain(requestId);
		},
	);

	it("counts exactly the numbers that full would store", async () => {
		const [full] = await sent(event("full"));
		const [off] = await sent(event("off"));
		const { hour, kind, ...numbers } = off.body;
		expect(full.body).toMatchObject(numbers);
		expect(numbers).toEqual({
			deploymentId: "fixture-deployment",
			organizationId: "fixture-organization",
			statusCode: 200,
			cpuTime: 12.5,
			requestSize: 100,
			responseSize: 200,
		});
		expect(kind).toBe("request");
		expect(hour).toBe("2026-12-25T10:00:00.000Z");
	});

	it.each(["unknown", undefined])(
		"asks before it sends anything about a request whose setting is %s",
		async (requestLogs) => {
			const confirm = (setting: string) => () =>
				Response.json({
					scope: {
						deploymentId: "fixture-deployment",
						organizationId: "fixture-organization",
						requestLogs: setting,
					},
				});
			const off = await sent(event(requestLogs), confirm("off"));
			expect(off.map((call) => call.path)).toEqual([
				"/requests/setting",
				"/requests/count",
			]);
			expectNoCaller(off);

			const full = await sent(event(requestLogs), confirm("full"));
			expect(full.map((call) => call.path)).toEqual([
				"/requests/setting",
				"/requests/ingest",
			]);
			expectNoCaller([full[0]]);
		},
	);

	it("sends and logs nothing about a request whose setting cannot be read", async () => {
		const error = vi.spyOn(console, "error").mockReturnValue(undefined);
		const calls = await sent(event("unknown"));
		expect(calls.map((call) => call.path)).toEqual(["/requests/setting"]);
		expectNoCaller(calls);
		expectNoCaller([{ all: JSON.stringify(error.mock.calls) }]);
		error.mockRestore();
	});
});
