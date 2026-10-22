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
