import { describe, expect, it } from "vitest";

import {
	type ErrorEventInput,
	errorFingerprint,
	groupErrorEvents,
	normalizeErrorMessage,
	parseErrorLog,
	parseStackFrames,
} from "./error-issues.js";

// Log lines as the runtime reports them: an uncaught exception is logged as
// `<name> <message> <stack>`, and the stack usually omits its header.
const SITE = "sites/proj_1/dep_1/index.js";
const WRAPPER_FRAMES = [
	"    at __ploy_wrapper.js:200:35",
	"    at runWithPloyContext (__ploy_runtime/context-runtime.js:96:24)",
	"    at Object.fetch (__ploy_wrapper.js:199:17)",
].join("\n");

function uncaught(name: string, message: string, stack?: string) {
	return {
		message: {
			message: stack ? `${name} ${message} ${stack}` : `${name} ${message}`,
		},
		metadata: {
			source: "worker",
			exception: { name, message, hasStack: stack !== undefined },
		},
	};
}

const CANNOT_READ = uncaught(
	"TypeError",
	"Cannot read properties of undefined (reading 'profile')",
	[
		`    at readUserName (${SITE}:1004:15)`,
		`    at handleErrorRoute (${SITE}:1041:27)`,
		`    at Object.fetch (${SITE}:1092:29)`,
		WRAPPER_FRAMES,
	].join("\n"),
);

function event(
	id: string,
	log: { message: unknown; metadata: unknown },
	overrides: Partial<ErrorEventInput> = {},
): ErrorEventInput {
	return {
		id,
		timestamp: `2026-10-28T10:00:${id.padStart(2, "0")}.000Z`,
		deploymentId: "dep_1",
		requestUrl: "https://app.example.com/errors/test",
		traceId: `trace_${id}`,
		...log,
		...overrides,
	};
}

describe("parseStackFrames", () => {
	it("splits the header from V8 frames and marks the app's frames", () => {
		const { header, frames } = parseStackFrames(CANNOT_READ.message.message);
		expect(header).toBe(
			"TypeError Cannot read properties of undefined (reading 'profile')",
		);
		expect(frames.map((frame) => [frame.function, frame.inApp])).toEqual([
			["readUserName", true],
			["handleErrorRoute", true],
			["Object.fetch", true],
			[null, false],
			["runWithPloyContext", false],
			["Object.fetch", false],
		]);
		expect(frames[0]).toMatchObject({
			file: "index.js",
			line: 1004,
			column: 15,
		});
	});

	it("treats native frames as the runtime's", () => {
		const { frames } = parseStackFrames(
			`SyntaxError Bad JSON     at JSON.parse (<anonymous>)\n    at parseConfig (${SITE}:1024:15)`,
		);
		expect(frames.map((frame) => frame.inApp)).toEqual([false, true]);
	});

	it("does not read prose as a frame", () => {
		const { header, frames } = parseStackFrames(
			"Import failed at step (2) at row 14",
		);
		expect(frames).toEqual([]);
		expect(header).toBe("Import failed at step (2) at row 14");
	});

	it.each([
		"Job failed at 10:30:15",
		"Retry scheduled at noon (12:30:15)",
		"Sync failed     at 10:30:15",
	])("does not read a time as a frame: %s", (text) => {
		expect(parseStackFrames(text).frames).toEqual([]);
	});

	it("parses a long line without frames quickly", () => {
		const text = `${"  at x (".repeat(20_000)}${"  at y:1:".repeat(5_000)}`;
		const started = performance.now();
		parseErrorLog({ message: text }, null);
		expect(performance.now() - started).toBeLessThan(500);
	});
});

describe("parseErrorLog", () => {
	it("reads an uncaught TypeError", () => {
		expect(
			parseErrorLog(CANNOT_READ.message, CANNOT_READ.metadata),
		).toMatchObject({
			type: "TypeError",
			value: "Cannot read properties of undefined (reading 'profile')",
			mechanism: "uncaught",
			nonErrorThrown: false,
		});
	});

	it("names an Error subclass by its stack header", () => {
		const log = uncaught(
			"Error",
			"Card declined (code 51)",
			`PaymentDeclinedError: Card declined (code 51)\n    at chargeCard (${SITE}:1018:9)`,
		);
		expect(parseErrorLog(log.message, log.metadata)).toMatchObject({
			type: "PaymentDeclinedError",
			value: "Card declined (code 51)",
		});
	});

	it.each([
		["a string", "rate limit exceeded"],
		["undefined", "undefined"],
		["an object", "#<Object>"],
	])("flags a thrown %s, which has no stack", (_label, message) => {
		const log = uncaught("Error", message);
		expect(parseErrorLog(log.message, log.metadata)).toMatchObject({
			type: "Error",
			value: message,
			frames: [],
			nonErrorThrown: true,
		});
	});

	it("does not flag a real Error whose stack has no frames", () => {
		const log = uncaught(
			"Error",
			"Network connection lost.",
			"Error: Network connection lost.",
		);
		expect(parseErrorLog(log.message, log.metadata)).toMatchObject({
			type: "Error",
			value: "Network connection lost.",
			frames: [],
			nonErrorThrown: false,
		});
	});

	it("reads a rethrown error whose message carries its name", () => {
		const log = {
			message: {
				message:
					"Error PaymentDeclinedError: Card declined     at async serve.js:5129:18",
			},
			metadata: {
				source: "dispatcher",
				exception: {
					name: "Error",
					message: "PaymentDeclinedError: Card declined",
					hasStack: true,
				},
			},
		};
		expect(parseErrorLog(log.message, log.metadata)).toMatchObject({
			type: "PaymentDeclinedError",
			value: "Card declined",
		});
	});

	it.each([
		["Error undefined", true],
		["Error #<Object>", true],
		["Error rate limit exceeded", false],
	])(
		"flags only known non-Error values in unmarked logs: %s",
		(text, flagged) => {
			expect(
				parseErrorLog({ message: text }, { source: "worker" })?.nonErrorThrown,
			).toBe(flagged);
		},
	);

	it("reads a plain Error passed to console.error", () => {
		expect(
			parseErrorLog(
				{
					message: `Error: Inventory sync failed: upstream returned 502\n    at syncInventory (${SITE}:1034:9)`,
				},
				{ source: "worker" },
			),
		).toMatchObject({
			type: "Error",
			value: "Inventory sync failed: upstream returned 502",
			context: null,
		});
	});

	it("reads an Error passed to console.error", () => {
		expect(
			parseErrorLog(
				{
					message: `Checkout failed: PaymentDeclinedError: Card declined\n    at chargeCard (${SITE}:1018:9)`,
				},
				{ source: "worker" },
			),
		).toMatchObject({
			type: "PaymentDeclinedError",
			value: "Card declined",
			context: "Checkout failed:",
			mechanism: "console",
			frames: [expect.objectContaining({ function: "chargeCard" })],
		});
	});

	it("reads a plain console.error message", () => {
		expect(
			parseErrorLog(
				{ message: "Webhook wh_1 rejected: signature mismatch" },
				{ source: "worker" },
			),
		).toMatchObject({
			type: null,
			value: "Webhook wh_1 rejected: signature mismatch",
			mechanism: "console",
		});
	});

	it("reads logs from before exceptions were marked", () => {
		expect(
			parseErrorLog(CANNOT_READ.message, { source: "worker" }),
		).toMatchObject({
			type: "TypeError",
			value: "Cannot read properties of undefined (reading 'profile')",
			mechanism: "uncaught",
		});
	});

	it("reads a payload-only log", () => {
		expect(parseErrorLog({ payload: { code: "E_QUOTA" } }, null)).toMatchObject(
			{ type: null, value: '{"code":"E_QUOTA"}' },
		);
	});

	it("ignores an empty log", () => {
		expect(parseErrorLog({ message: "  " }, null)).toBeNull();
		expect(parseErrorLog(null, null)).toBeNull();
	});
});

describe("failures Ploy logs outside a request", () => {
	const failure = (id: string, cron: string, error: string) =>
		event(id, {
			message: {
				message: `CronExecutionError: Cron ${cron} failed: ${error}`,
			},
			metadata: { source: "cron", issueKey: `cron:${cron}` },
		});

	it("groups by what failed and the error, and keeps the source", () => {
		const { issues } = groupErrorEvents([
			failure("a", "SYNC", "No scheduled handler found"),
			failure("b", "SYNC", "No scheduled handler found"),
			failure("c", "REPORT", "No scheduled handler found"),
			failure("d", "SYNC", "TypeError: boom"),
		]);
		expect(
			issues
				.map((issue) => [issue.source, issue.type, issue.value, issue.count])
				.sort(),
		).toEqual([
			[
				"cron",
				"CronExecutionError",
				"Cron REPORT failed: No scheduled handler found",
				1,
			],
			[
				"cron",
				"CronExecutionError",
				"Cron SYNC failed: No scheduled handler found",
				2,
			],
			["cron", "CronExecutionError", "Cron SYNC failed: TypeError: boom", 1],
		]);
	});

	it("keeps the source the app's own errors were logged with", () => {
		const [issue] = groupErrorEvents([event("a", CANNOT_READ)]).issues;
		expect(issue?.source).toBe("worker");
	});
});

describe("normalizeErrorMessage", () => {
	it.each([
		["Order 1001 not found", "Order <n> not found"],
		["Webhook wh_1 rejected", "Webhook <id> rejected"],
		["Event evt_qhzkcwrtmbxp failed", "Event <id> failed"],
		["Missing user_settings row", "Missing user_settings row"],
		[
			"User 3f2b8c1e-1d2a-4c5b-9e8f-0a1b2c3d4e5f missing",
			"User <uuid> missing",
		],
		["Commit 9fceb02d0ae598e9 failed", "Commit <hex> failed"],
		["GET https://api.example.com/v1/x?id=4 → 502", "GET <url> → <n>"],
		["Mail to ada@example.com bounced", "Mail to <email> bounced"],
		["Expired at 2026-10-28T10:00:00Z", "Expired at <timestamp>"],
		[
			"Cannot read properties of undefined (reading 'profile')",
			"Cannot read properties of undefined (reading 'profile')",
		],
	])("%s", (input, expected) => {
		expect(normalizeErrorMessage(input)).toBe(expected);
	});
});

describe("errorFingerprint", () => {
	it("ignores line numbers, so a redeploy keeps the issue", () => {
		const before = parseErrorLog(CANNOT_READ.message, CANNOT_READ.metadata);
		const redeployed = "sites/proj_1/dep_2/index.js";
		const shifted = uncaught(
			"TypeError",
			"Cannot read properties of undefined (reading 'profile')",
			[
				`    at readUserName (${redeployed}:2004:3)`,
				`    at handleErrorRoute (${redeployed}:2041:8)`,
				`    at Object.fetch (${redeployed}:2092:2)`,
				WRAPPER_FRAMES,
			].join("\n"),
		);
		const after = parseErrorLog(shifted.message, shifted.metadata);
		expect(before && errorFingerprint(before)).toBe(
			after && errorFingerprint(after),
		);
	});

	it("tells errors of different types apart", () => {
		const typeError = parseErrorLog(CANNOT_READ.message, CANNOT_READ.metadata);
		const rangeError = uncaught(
			"RangeError",
			"Invalid array length",
			`    at readUserName (${SITE}:1004:15)`,
		);
		const parsed = parseErrorLog(rangeError.message, rangeError.metadata);
		expect(typeError && errorFingerprint(typeError)).not.toBe(
			parsed && errorFingerprint(parsed),
		);
	});

	it("tells apart errors thrown only from anonymous functions", () => {
		const anonymous = (message: string) => {
			const log = uncaught(
				"TypeError",
				message,
				`    at ${SITE}:10:5\n    at ${SITE}:20:7`,
			);
			const parsed = parseErrorLog(log.message, log.metadata);
			return parsed && errorFingerprint(parsed);
		};
		expect(anonymous("a is not a function")).not.toBe(
			anonymous("Cannot read properties of null (reading 'id')"),
		);
		expect(anonymous("Order 1 not found")).toBe(anonymous("Order 2 not found"));
	});
});

describe("groupErrorEvents", () => {
	it("groups by stack, not by the message's variable parts", () => {
		const orderNotFound = (orderId: string) =>
			uncaught(
				"Error",
				`Order ${orderId} not found`,
				`    at loadOrder (${SITE}:1008:9)\n    at handleErrorRoute (${SITE}:1049:14)`,
			);
		const { issues, pathCount } = groupErrorEvents([
			event("1", CANNOT_READ),
			event("2", CANNOT_READ, {
				deploymentId: "dep_2",
				requestUrl: "https://app.example.com/users/2",
			}),
			event("3", orderNotFound("1001")),
			event("4", orderNotFound("1002")),
			event("5", orderNotFound("1003")),
		]);

		expect(issues).toHaveLength(2);
		const [orders, cannotRead] = issues;
		expect(orders).toMatchObject({
			type: "Error",
			value: "Order 1003 not found",
			culprit: "loadOrder (index.js:1008)",
			count: 3,
			firstSeen: "2026-10-28T10:00:03.000Z",
			lastSeen: "2026-10-28T10:00:05.000Z",
		});
		expect(orders?.events.map((e) => e.value)).toEqual([
			"Order 1003 not found",
			"Order 1002 not found",
			"Order 1001 not found",
		]);
		expect(cannotRead).toMatchObject({
			type: "TypeError",
			count: 2,
			deploymentIds: ["dep_2", "dep_1"],
			paths: [
				{ path: "/users/2", count: 1 },
				{ path: "/errors/test", count: 1 },
			],
			pathCount: 2,
		});
		expect(pathCount).toBe(2);
	});

	it("groups stackless errors by their normalized message", () => {
		const { issues } = groupErrorEvents([
			event("1", {
				message: { message: "Webhook wh_1 rejected: signature mismatch" },
				metadata: { source: "worker" },
			}),
			event("2", {
				message: { message: "Webhook wh_2 rejected: signature mismatch" },
				metadata: { source: "worker" },
			}),
			event("3", uncaught("Error", "undefined")),
			event("4", uncaught("Error", "rate limit exceeded")),
		]);
		expect(
			issues.map((issue) => [issue.value, issue.count, issue.nonErrorThrown]),
		).toEqual([
			["rate limit exceeded", 1, true],
			["undefined", 1, true],
			["Webhook wh_2 rejected: signature mismatch", 2, false],
		]);
	});

	const dispatcherCopy = {
		message: {
			message:
				"TypeError Cannot read properties of undefined (reading 'profile')     at async serve.js:5129:18",
		},
		metadata: {
			source: "dispatcher",
			exception: {
				name: "TypeError",
				message: "Cannot read properties of undefined (reading 'profile')",
				hasStack: true,
			},
		},
	};

	it("skips the dispatcher's copy of each uncaught exception", () => {
		const { issues } = groupErrorEvents([
			event("1", CANNOT_READ),
			event("2", dispatcherCopy),
			event("3", {
				message: { message: '[handler] Request failed {"request_id":"r"}' },
				metadata: { source: "dispatcher" },
			}),
		]);
		expect(issues).toHaveLength(1);
		expect(issues[0]?.count).toBe(1);
	});

	it("keeps an error only the dispatcher logged", () => {
		const { issues } = groupErrorEvents([
			event("1", CANNOT_READ, { timestamp: "2026-10-28T10:00:00.000Z" }),
			event("2", dispatcherCopy, { timestamp: "2026-10-28T10:05:00.000Z" }),
			event("3", dispatcherCopy, {
				timestamp: "2026-10-28T10:00:01.000Z",
				requestUrl: "https://app.example.com/other",
			}),
		]);
		expect(issues.map((issue) => issue.count)).toEqual([2, 1]);
	});

	it("leaves out Ploy's own notices", () => {
		const { issues } = groupErrorEvents([
			event("1", {
				message: {
					message:
						"Worker exceeded its CPU time limit and was stopped after 1003 ms of CPU time.",
				},
				metadata: { source: "worker", platform: "cpuLimit" },
			}),
			event("2", {
				message: {
					message:
						"Worker exceeded its CPU time limit and was stopped after 87 ms of CPU time.",
				},
				metadata: { source: "worker" },
			}),
		]);
		expect(issues).toEqual([]);
	});

	it("names no path for errors stored without one", () => {
		const { issues, pathCount } = groupErrorEvents(
			["1", "2"].map((id) => ({
				...event(id, uncaught("TypeError", "boom", `    at a (${SITE}:1:1)`)),
				requestUrl: "",
			})),
		);
		expect(pathCount).toBe(0);
		expect(issues).toMatchObject([{ count: 2, paths: [], pathCount: 0 }]);
	});

	it("keeps an uncaught error and the same error logged apart", () => {
		const stack = `    at chargeCard (${SITE}:1018:9)`;
		const { issues } = groupErrorEvents([
			event("1", uncaught("PaymentDeclinedError", "Card declined", stack)),
			event("2", {
				message: {
					message: `Checkout failed: PaymentDeclinedError: Card declined\n${stack}`,
				},
				metadata: { source: "worker" },
			}),
		]);
		expect(issues.map((issue) => issue.mechanism)).toEqual([
			"console",
			"uncaught",
		]);
	});
});
