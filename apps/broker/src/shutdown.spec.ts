import { Agent } from "node:http";
import { connect } from "node:net";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { db, WorkflowExecutionStatus } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import {
	call,
	createScope,
	killBrokers,
	type Services,
	startBroker,
	startServices,
	wait,
} from "./broker-process.test-helpers.js";
import {
	createShutdown,
	resolveDrainSeconds,
	SHUTDOWN_BUDGET_MS,
	type ShutdownPlan,
	shutdownSchedule,
} from "./shutdown.js";

describe("BROKER_DRAIN_SECONDS", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test.each([
		[undefined, 0],
		["", 0],
		["0", 0],
		["10", 10],
		[" 30 ", 30],
	])("accepts %j", (value, seconds) => {
		const error = vi.spyOn(logger, "error");
		expect(resolveDrainSeconds({ BROKER_DRAIN_SECONDS: value })).toBe(seconds);
		expect(error).not.toHaveBeenCalled();
	});

	test.each(["31", "3600"])("limits %j to 30", (value) => {
		const warn = vi.spyOn(logger, "warn").mockReturnValue(undefined);
		expect(resolveDrainSeconds({ BROKER_DRAIN_SECONDS: value })).toBe(30);
		expect(warn).toHaveBeenCalledOnce();
	});

	test.each(["-1", "2.5", "10s", "NaN", "Infinity"])(
		"reports %j and does not drain",
		(value) => {
			const error = vi.spyOn(logger, "error").mockReturnValue(undefined);
			expect(resolveDrainSeconds({ BROKER_DRAIN_SECONDS: value })).toBe(0);
			expect(error).toHaveBeenCalledOnce();
		},
	);
});

describe("shutdown sequence", () => {
	const events: string[] = [];

	function plan(overrides: Partial<ShutdownPlan> = {}): ShutdownPlan {
		return {
			drainSeconds: 0,
			calls: {
				endConnections: () => events.push("end-connections"),
				stopAccepting: () => events.push("close"),
				ended: async () => undefined,
			},
			stopWork: async () => events.push("stop-work"),
			releaseWork: async () => {
				events.push("release");
			},
			finish: async () => {
				events.push("finish");
			},
			exit: (code) => {
				events.push(`exit ${String(code)} at ${String(Date.now())}`);
			},
			...overrides,
		};
	}

	beforeEach(() => {
		events.length = 0;
		vi.useFakeTimers({ now: 0 });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("closes at once without a drain", async () => {
		createShutdown(plan())("SIGTERM");
		await vi.advanceTimersByTimeAsync(0);

		expect(events).toEqual([
			"stop-work",
			"end-connections",
			"close",
			"release",
			"finish",
			"exit 0 at 0",
		]);
	});

	test("closes after the drain", async () => {
		createShutdown(plan({ drainSeconds: 10 }))("SIGTERM");
		await vi.advanceTimersByTimeAsync(9_999);
		expect(events).toEqual(["stop-work", "end-connections"]);

		await vi.advanceTimersByTimeAsync(1);
		expect(events.slice(2)).toEqual([
			"close",
			"release",
			"finish",
			"exit 0 at 10000",
		]);
	});

	test.each([0, 10, 30])(
		"hands work back inside the budget after a drain of %i s",
		async (drainSeconds) => {
			const { workDeadlineMs } = shutdownSchedule(drainSeconds);
			const never = new Promise<void>(() => undefined);
			createShutdown(plan({ drainSeconds, stopWork: () => never }))("SIGTERM");

			await vi.advanceTimersByTimeAsync(workDeadlineMs - 1);
			expect(events).not.toContain("release");
			await vi.advanceTimersByTimeAsync(1);
			expect(events.at(-1)).toBe(`exit 0 at ${String(workDeadlineMs)}`);
			expect(workDeadlineMs).toBeLessThan(SHUTDOWN_BUDGET_MS);
		},
	);

	test("exits with 1 when the budget is used up", async () => {
		const never = new Promise<void>(() => undefined);
		createShutdown(plan({ stopWork: () => never, releaseWork: () => never }))(
			"SIGTERM",
		);
		await vi.advanceTimersByTimeAsync(60_000);

		expect(events.filter((event) => event.startsWith("exit"))).toEqual([
			`exit 1 at ${String(SHUTDOWN_BUDGET_MS)}`,
		]);
	});

	test("does not wait long for the trace flush", async () => {
		createShutdown(plan({ finish: () => new Promise(() => undefined) }))(
			"SIGTERM",
		);
		await vi.advanceTimersByTimeAsync(3_000);

		expect(events.at(-1)).toBe("exit 0 at 3000");
	});

	test("exits with 1 when a step fails", async () => {
		createShutdown(
			plan({
				drainSeconds: 10,
				stopWork: async () => {
					throw new Error("failed");
				},
			}),
		)("SIGTERM");
		await vi.advanceTimersByTimeAsync(10_000);

		expect(events.at(-1)).toBe("exit 1 at 10000");
	});

	test("ignores later signals", async () => {
		const shutdown = createShutdown(plan({ drainSeconds: 10 }));
		shutdown("SIGTERM");
		await vi.advanceTimersByTimeAsync(5_000);
		shutdown("SIGTERM");
		shutdown("SIGINT");
		await vi.advanceTimersByTimeAsync(60_000);

		expect(events).toEqual([
			"stop-work",
			"end-connections",
			"close",
			"release",
			"finish",
			"exit 0 at 10000",
			// The budget timer; the process is gone by then.
			`exit 1 at ${String(SHUTDOWN_BUDGET_MS)}`,
		]);
	});
});

describe("broker process", () => {
	const scope = createScope("broker-shutdown");
	const resource = (type: string, id: string) =>
		`/runtime/${scope.organizationId}/${scope.projectId}/${scope.deploymentId}/${type}/${id}/${type === "nextjs-cache" ? "isr" : "shutdown"}`;
	let services: Services;

	beforeAll(async () => {
		services = await startServices(scope.deploymentHost);
	});

	beforeEach(async () => {
		services.calls.length = 0;
		services.dbDelayMs = 0;
		services.respond = async () => ({ success: true });
		await scope.create();
	});

	afterEach(async () => {
		await killBrokers();
		await scope.remove();
	});

	afterAll(() => services.close());

	async function firstCall(): Promise<void> {
		await vi.waitFor(() => expect(services.calls).toHaveLength(1), {
			timeout: 10_000,
		});
	}

	async function status(id: string) {
		const row = await db.query.workflowExecution.findFirst({
			where: { id },
			columns: { status: true, errorMessage: true },
		});
		return row?.status;
	}

	test("closes the listener at once by default", async () => {
		const broker = await startBroker(services);
		services.respond = async () => {
			await wait(2_000);
			return { success: true };
		};
		await scope.addWorkflows(["shutdown-default"]);
		await firstCall();

		broker.kill();
		await vi.waitFor(
			() => expect(call(broker.url)).rejects.toThrow("ECONNREFUSED"),
			{ timeout: 500 },
		);
		// The running workflow is waited for, as its end is then recorded.
		const exit = await broker.exited;

		expect(services.calls[0].endedAt).toBeDefined();
		expect(exit).toMatchObject({ code: 0, signal: null });
		expect(exit.durationMs).toBeLessThan(5_000);
	});

	test("does not wait for a delivery by default", async () => {
		const broker = await startBroker(services);
		services.respond = async () => {
			await wait(10_000);
			return { success: true };
		};
		await scope.addMessages(["shutdown-default-message"]);
		await firstCall();

		broker.kill();
		const exit = await broker.exited;

		expect(exit.code).toBe(0);
		expect(exit.durationMs).toBeLessThan(3_000);
	});

	test("answers every kind of call while draining and claims nothing", async () => {
		const broker = await startBroker(services, { BROKER_DRAIN_SECONDS: "3" });
		const keepAlive = new Agent({ keepAlive: true });
		expect((await call(broker.url, undefined, keepAlive)).connection).toBe(
			"keep-alive",
		);

		broker.kill();
		await wait(300);
		await scope.addCron("shutdown-cron", "* * * * * *");
		await scope.addMessages(["shutdown-message"]);
		await scope.addTimers(["shutdown-timer"]);
		await scope.addWorkflows(["shutdown-workflow"]);

		const calls: [string, object?][] = [
			["/"],
			[`${resource("cache", "c")}/set`, { key: "a", value: "1", ttl: 60 }],
			[`${resource("cache", "c")}/get`, { key: "a" }],
			[`${resource("state", "s")}/get`, { key: "a" }],
			[`${resource("queue", scope.queueId)}/send`, { payload: {} }],
			[
				`${resource("timer", scope.timerId)}/set`,
				{ id: "set-while-draining", scheduledTime: Date.now() },
			],
			[`${resource("workflow", scope.workflowId)}/trigger`, { input: {} }],
			[
				`${resource("fs", "f")}/put`,
				{ key: "a", value: "1", contentType: "text/plain" },
			],
			[`${resource("nextjs-cache", scope.projectId)}/get`, { key: "/a" }],
			[
				`${resource("nextjs-cache", scope.projectId)}/tags/revalidate`,
				{ tags: [{ tag: "a" }] },
			],
		];
		for (const [path, body] of calls) {
			const answer = await call(broker.url + path, body, keepAlive);
			expect([path, answer.status]).toEqual([path, 200]);
			expect(answer.connection).toBe("close");
			if (body) {
				expect(JSON.parse(answer.body)).not.toHaveProperty("success", false);
			}
		}

		const exit = await broker.exited;
		expect(exit.code).toBe(0);
		expect(exit.durationMs).toBeGreaterThanOrEqual(3_000);
		expect(exit.durationMs).toBeLessThan(6_000);
		expect(services.calls).toEqual([]);
	});

	test("finishes open calls and running work, not idle connections", async () => {
		const broker = await startBroker(services, { BROKER_DRAIN_SECONDS: "1" });
		services.respond = async () => {
			await wait(4_000);
			return { success: true };
		};
		await scope.addMessages(["shutdown-running"]);
		await firstCall();
		services.dbDelayMs = 3_000;
		const idle = new Agent({ keepAlive: true });
		await call(broker.url, undefined, idle);
		const silent = connect(broker.port, "127.0.0.1");
		silent.on("error", () => undefined);

		broker.kill();
		await wait(500);
		const slowUrl = `${broker.url}${resource("state", "s")}/get`;
		const slow = call(slowUrl, { key: "a" }, new Agent({ keepAlive: true }));
		broker.kill();
		broker.kill("SIGINT");
		await wait(1_000);
		await expect(call(broker.url)).rejects.toThrow("ECONNREFUSED");

		expect((await slow).status).toBe(200);
		const exit = await broker.exited;
		expect(exit).toMatchObject({ code: 0, signal: null });
		expect(exit.durationMs).toBeGreaterThanOrEqual(3_400);
		expect(exit.durationMs).toBeLessThan(6_500);
		expect(broker.output().match(/starting graceful shutdown/g)).toHaveLength(
			1,
		);
		const message = await db.query.queueMessage.findFirst({
			where: { id: "shutdown-running" },
		});
		expect(message?.status).toBe("acknowledged");
		silent.destroy();
		idle.destroy();
	});

	test("hands back a workflow that takes too long by default", async () => {
		const broker = await startBroker(services);
		services.respond = async () => await new Promise(() => undefined);
		await scope.addWorkflows(["shutdown-long"]);
		await firstCall();
		await call(`${broker.url}/workflow/step/start`, {
			executionId: "shutdown-long",
			stepName: "one",
			stepIndex: 0,
		});

		broker.kill();
		const exit = await broker.exited;

		expect(exit).toMatchObject({ code: 0, signal: null });
		expect(exit.durationMs).toBeGreaterThanOrEqual(30_000);
		expect(exit.durationMs).toBeLessThan(35_000);
		expect(await status("shutdown-long")).toBe(WorkflowExecutionStatus.PENDING);
		const step = await db.query.workflowStepExecution.findFirst({
			where: { workflowExecutionId: "shutdown-long" },
		});
		expect(step?.status).toBe("pending");
	}, 60_000);

	test("hands back a workflow whose handler is unavailable", async () => {
		const broker = await startBroker(services);
		services.respond = async () => 503;
		await scope.addWorkflows(["shutdown-retry"]);
		await firstCall();

		broker.kill();
		const exit = await broker.exited;

		expect(exit.code).toBe(0);
		expect(services.calls).toHaveLength(1);
		expect(await status("shutdown-retry")).toBe(
			WorkflowExecutionStatus.PENDING,
		);
	});
});
