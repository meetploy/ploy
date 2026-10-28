import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET, POST, registerHandlers } from "./handler.js";

import type { PloyContext } from "./types.js";

const PLOY_HANDLERS_SYMBOL = Symbol.for("__ploy-handlers__");
const ployContextKey = "__PLOY_DEV_CONTEXT__";

function cronRequest(headers: Record<string, string>): Request {
	return new Request("http://localhost:3000/ploy-handler", {
		method: "POST",
		headers: { "X-Ploy-Cron-Trigger": "true", ...headers },
	});
}

describe("POST cron trigger", () => {
	const originalContext = (globalThis as Record<string, unknown>)[
		ployContextKey
	];
	const env = { DB: "db-binding" };

	beforeEach(() => {
		const context: PloyContext = {
			env: env as unknown as PloyContext["env"],
			cf: undefined,
			ctx: undefined,
		};
		(globalThis as Record<string, unknown>)[ployContextKey] = context;
	});

	afterEach(() => {
		Reflect.deleteProperty(
			globalThis as Record<symbol, unknown>,
			PLOY_HANDLERS_SYMBOL,
		);
		(globalThis as Record<string, unknown>)[ployContextKey] = originalContext;
		vi.restoreAllMocks();
	});

	it("delivers the trigger to the scheduled handler", async () => {
		const calls: { cron: string; scheduledTime: number; env: unknown }[] = [];
		registerHandlers({
			scheduled: (event, handlerEnv) => {
				calls.push({
					cron: event.cron,
					scheduledTime: event.scheduledTime,
					env: handlerEnv,
				});
			},
		});

		const response = await POST(
			cronRequest({
				"X-Ploy-Cron-Expression": "*/10 * * * * *",
				"X-Ploy-Cron-Scheduled-Time": "1700000000000",
			}),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ success: true, noRetry: false });
		expect(calls).toEqual([
			{ cron: "*/10 * * * * *", scheduledTime: 1700000000000, env },
		]);
	});

	it("reports a handler that asked not to be retried", async () => {
		registerHandlers({
			scheduled: (event) => {
				event.noRetry();
			},
		});

		const response = await POST(
			cronRequest({ "X-Ploy-Cron-Expression": "* * * * *" }),
		);

		expect(await response.json()).toEqual({ success: true, noRetry: true });
	});

	it("rejects a trigger without a cron expression", async () => {
		registerHandlers({ scheduled: () => {} });

		const response = await POST(cronRequest({}));

		expect(response.status).toBe(400);
	});

	it("returns 404 when the project has no scheduled handler", async () => {
		registerHandlers({});

		const response = await POST(
			cronRequest({ "X-Ploy-Cron-Expression": "* * * * *" }),
		);

		expect(response.status).toBe(404);
	});

	it("reports a handler failure without crashing the route", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		registerHandlers({
			scheduled: () => {
				throw new Error("boom");
			},
		});

		const response = await POST(
			cronRequest({ "X-Ploy-Cron-Expression": "* * * * *" }),
		);

		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ success: false, error: "boom" });
	});

	it("advertises the scheduled handler on GET", async () => {
		registerHandlers({ scheduled: () => {} });

		const response = await GET();

		expect(await response.json()).toMatchObject({
			hasScheduledHandler: true,
		});
	});
});

describe("POST workflow execution", () => {
	const originalContext = (globalThis as Record<string, unknown>)[
		ployContextKey
	];
	let steps: Map<string, unknown>;
	let calls: string[];

	beforeEach(() => {
		const context: PloyContext = {
			env: {} as PloyContext["env"],
			cf: undefined,
			ctx: undefined,
		};
		(globalThis as Record<string, unknown>)[ployContextKey] = context;
		steps = new Map();
		calls = [];
		// The emulator's workflow routes, in memory.
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			const path = new URL(url).pathname.replace("/workflow/", "");
			const body = JSON.parse(String(init.body)) as {
				stepName: string;
				output?: unknown;
			};
			calls.push(path);
			if (path === "step/start") {
				return Response.json(
					steps.has(body.stepName)
						? { alreadyCompleted: true, output: steps.get(body.stepName) }
						: { alreadyCompleted: false },
				);
			}
			if (path === "step/complete") {
				steps.set(body.stepName, body.output);
			}
			return Response.json({ success: true });
		});
		registerHandlers({
			workflows: {
				wf: {
					handler: async ({ step }) => {
						const a = await step.run("a", () => 1);
						await step.sleep(60_000);
						return await step.run("b", () => a + 1);
					},
				},
			},
		});
	});

	afterEach(() => {
		Reflect.deleteProperty(
			globalThis as Record<symbol, unknown>,
			PLOY_HANDLERS_SYMBOL,
		);
		(globalThis as Record<string, unknown>)[ployContextKey] = originalContext;
		vi.unstubAllGlobals();
	});

	const dispatch = async (suspendable: boolean) =>
		(await (
			await POST(
				new Request("http://localhost:3000/ploy-handler", {
					method: "POST",
					headers: {
						"X-Ploy-Workflow-Execution": "true",
						"X-Ploy-Workflow-Name": "wf",
						"X-Ploy-Execution-Id": "exec",
						...(suspendable ? { "X-Ploy-Workflow-Suspendable": "true" } : {}),
					},
					body: JSON.stringify({}),
				}),
			)
		).json()) as Record<string, unknown>;

	it("runs one step per suspendable dispatch and suspends on sleep", async () => {
		// Step a runs, then the sleep records its end time and suspends.
		const sleeping = await dispatch(true);
		expect(sleeping).toMatchObject({ success: true, suspended: true });
		expect(sleeping.resumeAt).toBeGreaterThan(Date.now() + 50_000);
		expect(steps.get("a")).toBe(1);

		// A dispatch before the sleep ends suspends again until the same time.
		expect(await dispatch(true)).toEqual(sleeping);
		expect(calls).not.toContain("complete");

		steps.set("__sleep_1", { sleptMs: 60_000, resumeAt: Date.now() - 1 });
		expect(await dispatch(true)).toEqual({ success: true, output: 2 });
		expect(calls).toContain("complete");
	});

	it("runs the whole workflow when the dispatcher is not suspendable", async () => {
		steps.set("__sleep_1", { sleptMs: 60_000 });

		expect(await dispatch(false)).toEqual({ success: true, output: 2 });
	});
});

describe("workflow step runtime", () => {
	it("is the shared runtime, copied by the build", () => {
		const read = (path: string) =>
			readFileSync(new URL(path, import.meta.url), "utf8");
		expect(read("./workflow-step-runtime.ts")).toBe(
			read("../../shared/src/workflow-step-runtime.ts"),
		);
	});
});
