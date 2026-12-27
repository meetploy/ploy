import { createServer, type Server, type ServerResponse } from "node:http";

import { Hono } from "hono";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
	createSandboxRoutes,
	SandboxManager,
	type SandboxRecord,
} from "@meetploy/sandbox-core";

import { BoatRuntime } from "./boat-runtime.js";

import type { AddressInfo } from "node:net";

const MACHINE = "bx_secretxd";
const servers: Server[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

/** How the stand-in answers one read: a body, or its own way of failing. */
type Answer =
	| { status?: number; body: unknown }
	| "hang"
	| "hang in body"
	| "hang in error";

function send(response: ServerResponse, answer: Answer) {
	if (answer === "hang") {
		return;
	}
	const isCutShort = answer === "hang in body" || answer === "hang in error";
	const status = isCutShort
		? answer === "hang in body"
			? 200
			: 500
		: (answer.status ?? 200);
	response.writeHead(status, { "Content-Type": "application/json" });
	if (isCutShort) {
		response.write('{"oomKills":');
		return;
	}
	response.end(
		typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body),
	);
}

/**
 * Asks the service through its route, with the real manager, runtime and Boat
 * client; a local server stands in for Boat.
 */
async function ask(
	usage: Answer,
	sandbox: Answer,
	{ handle = MACHINE }: { handle?: string } = {},
) {
	const requests: string[] = [];
	const ended: string[] = [];
	const server = createServer((request, response) => {
		const url = request.url!;
		requests.push(`${request.method!} ${decodeURIComponent(url)}`);
		response.on("close", () => {
			if (!response.writableFinished) {
				ended.push(url.includes("/usage") ? "usage" : "sandbox");
			}
		});
		send(response, url.includes("/usage") ? usage : sandbox);
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const record: SandboxRecord = {
		id: "record",
		externalId: "task",
		containerId: handle,
		status: "running",
		volumeName: "volume",
		image: "image",
		lastActiveAt: new Date(0),
	};
	const never = async () => {
		throw new Error("the question must not write");
	};
	const manager = new SandboxManager({
		runtime: new BoatRuntime({
			apiKey: "synthetic-test-key",
			basePath: `http://127.0.0.1:${String(port)}`,
			logger,
		}),
		logger,
		prepareLaunch: async () => ({ env: {} }),
		store: {
			find: async () => record,
			create: never,
			update: never,
			touch: never,
		},
	});
	const app = new Hono().route("/", createSandboxRoutes(manager, { logger }));
	const startedAt = performance.now();
	const response = await app.request("/task/resource-record", {
		method: "POST",
		body: JSON.stringify({
			scope: {
				organizationId: "org",
				projectId: "project",
				bindingName: "SANDBOX",
				externalId: "task",
			},
		}),
	});
	const text = await response.text();
	return {
		status: response.status,
		text,
		answer: () => JSON.parse(text) as unknown,
		ms: performance.now() - startedAt,
		requests,
		ended,
		logger,
	};
}

const usageBody = {
	ok: true,
	type: "sandbox.usage",
	sandboxId: MACHINE,
	dollars: 12.34,
	peakMemoryBytes: 8_000_000_000,
	oomKills: 2,
};
const sandboxBody = (sandbox: object) => ({
	ok: true,
	type: "sandbox.info",
	sandbox: {
		id: MACHINE,
		name: "Acme machine",
		state: "ready",
		desktopUrl: "https://desktop.test/?token=marked-secret",
		...sandbox,
	},
});
const REBOOT = { at: "2026-12-01T10:00:00.000Z", reason: "crash" };
const machine = { memoryGB: 8, lastReboot: REBOOT };
const USAGE_FIELDS = { peakMemoryBytes: 8_000_000_000, memoryKills: 2 };
const SANDBOX_FIELDS = {
	memoryBytes: 8_589_934_592,
	lastRestart: { at: Date.UTC(2026, 11, 1, 10), crashed: true },
};

describe("the provider's record of a Boat machine", () => {
	test("a full answer, from two reads and nothing else", async () => {
		const { answer, logger, requests, status } = await ask(
			{ body: usageBody },
			{ body: sandboxBody(machine) },
		);
		expect(status).toBe(200);
		expect(answer()).toStrictEqual({ ...USAGE_FIELDS, ...SANDBOX_FIELDS });
		expect(requests.sort()).toEqual([
			`GET /sandboxes/${MACHINE}`,
			`GET /sandboxes/${MACHINE}/usage?include=peakMemoryBytes,oomKills`,
		]);
		expect(logger.warn).not.toHaveBeenCalled();
	});

	test("a handle that is not a Boat machine is not asked about", async () => {
		const { answer, requests } = await ask(
			{ body: usageBody },
			{ body: sandboxBody(machine) },
			{ handle: "0123456789abcdef" },
		);
		expect(answer()).toEqual({});
		expect(requests).toEqual([]);
	});

	const leak = { message: "Acme marked-secret", detail: MACHINE };
	const failures: [string, Answer, string][] = [
		[
			"500",
			{ status: 500, body: { code: "Acme marked-secret", ...leak } },
			"HTTP 500",
		],
		["401", { status: 401, body: leak }, "HTTP 401"],
		["404", { status: 404, body: "Acme marked-secret" }, "HTTP 404"],
		[
			"429",
			{ status: 429, body: { code: "rate_limited", ...leak } },
			"HTTP 429 rate_limited",
		],
		[
			"broken JSON",
			{ body: `Acme marked-secret ${MACHINE}` },
			"no usable answer (SyntaxError)",
		],
	];
	test.each(failures)(
		"one read fails (%s): the fields of the other are there",
		async (_name, failure, error) => {
			const withoutUsage = await ask(failure, { body: sandboxBody(machine) });
			expect(withoutUsage.answer()).toStrictEqual(SANDBOX_FIELDS);
			expect(withoutUsage.logger.warn.mock.calls).toEqual([
				["Could not read Boat resource record", { read: "usage", error }],
			]);
			const withoutSandbox = await ask({ body: usageBody }, failure);
			expect(withoutSandbox.answer()).toStrictEqual(USAGE_FIELDS);
			expect(withoutSandbox.logger.warn.mock.calls).toEqual([
				["Could not read Boat resource record", { read: "sandbox", error }],
			]);
		},
	);

	test.each(failures)(
		"both reads fail (%s): nothing known, and nothing of the provider gets out",
		async (_name, failure) => {
			const { logger, status, text } = await ask(failure, failure);
			expect([status, text]).toEqual([200, "{}"]);
			expect(logger.warn).toHaveBeenCalledTimes(2);
			const lines = JSON.stringify([
				logger.info.mock.calls,
				logger.warn.mock.calls,
				logger.error.mock.calls,
			]);
			for (const marked of ["marked-secret", "Acme", MACHINE]) {
				expect(lines).not.toContain(marked);
			}
		},
	);

	test("a read that hangs is ended after 4 s; the other's fields are there", async () => {
		const late = "no usable answer (TimeoutError)";
		const [usage, usageInBody, usageInError, sandbox, both] = await Promise.all(
			[
				ask("hang", { body: sandboxBody(machine) }),
				ask("hang in body", { body: sandboxBody(machine) }),
				ask("hang in error", { body: sandboxBody(machine) }),
				ask({ body: usageBody }, "hang"),
				ask("hang", "hang"),
			],
		);
		expect(usage.answer()).toStrictEqual(SANDBOX_FIELDS);
		expect(usageInBody.answer()).toStrictEqual(SANDBOX_FIELDS);
		expect(usageInError.answer()).toStrictEqual(SANDBOX_FIELDS);
		expect(sandbox.answer()).toStrictEqual(USAGE_FIELDS);
		expect(both.answer()).toEqual({});
		for (const { ms } of [usage, usageInBody, usageInError, sandbox, both]) {
			expect(ms).toBeGreaterThan(3900);
			expect(ms).toBeLessThan(4900);
		}
		await vi.waitFor(() => {
			expect(usage.ended).toEqual(["usage"]);
			expect(usageInBody.ended).toEqual(["usage"]);
			expect(usageInError.ended).toEqual(["usage"]);
			expect(sandbox.ended).toEqual(["sandbox"]);
			expect(both.ended.sort()).toEqual(["sandbox", "usage"]);
		});
		expect(usage.logger.warn.mock.calls).toEqual([
			["Could not read Boat resource record", { read: "usage", error: late }],
		]);
	});

	test.each([
		["null is an answer: no sample", { peakMemoryBytes: null }],
		["zero is an answer", { peakMemoryBytes: 0, oomKills: 0 }],
	])("usage: %s", async (_name, usage) => {
		const { answer } = await ask({ body: usage }, { body: {} });
		expect(answer()).toStrictEqual({
			peakMemoryBytes: usage.peakMemoryBytes,
			...("oomKills" in usage ? { memoryKills: usage.oomKills } : {}),
		});
	});

	test.each([
		["missing", undefined],
		["negative", -1],
		["text", "8000000000"],
		["a fraction", 1.5],
		["too large to be exact", 2 ** 60],
		["an object", { value: 1 }],
	])("a number that is %s is not known", async (_name, value) => {
		const { answer, status } = await ask(
			{ body: { peakMemoryBytes: value, oomKills: 3 } },
			{ body: sandboxBody({ memoryGB: value, lastReboot: null }) },
		);
		expect(status).toBe(200);
		expect(answer()).toStrictEqual({ memoryKills: 3, lastRestart: null });
		const kills = await ask(
			{ body: { peakMemoryBytes: 5, oomKills: value } },
			{ body: sandboxBody({ memoryGB: 4 }) },
		);
		expect(kills.answer()).toStrictEqual({
			peakMemoryBytes: 5,
			memoryBytes: 4_294_967_296,
		});
	});

	test("null is no count and no size", async () => {
		const { answer } = await ask(
			{ body: { oomKills: null } },
			{ body: sandboxBody({ memoryGB: null }) },
		);
		expect(answer()).toStrictEqual({});
	});

	test.each([
		["never restarted", null, null],
		["crash", REBOOT, SANDBOX_FIELDS.lastRestart],
		[
			"a longer crash reason, in another time zone",
			{ at: "2026-12-01T11:00:00+01:00", reason: "crash: Acme marked-secret" },
			SANDBOX_FIELDS.lastRestart,
		],
		[
			"clean",
			{ ...REBOOT, reason: "clean" },
			{ ...SANDBOX_FIELDS.lastRestart, crashed: false },
		],
		[
			"unknown",
			{ ...REBOOT, reason: "unknown" },
			{ ...SANDBOX_FIELDS.lastRestart, crashed: false },
		],
	])("last restart: %s", async (_name, lastReboot, lastRestart) => {
		const { answer, text } = await ask(
			{ body: {} },
			{ body: sandboxBody({ lastReboot }) },
		);
		expect(answer()).toStrictEqual({ lastRestart });
		expect(text).not.toContain("Acme");
	});

	test.each([
		["missing", undefined],
		["no date", { reason: "crash" }],
		["a bad date", { at: "yesterday", reason: "crash" }],
		["a day that does not exist", { ...REBOOT, at: "2026-02-31T00:00:00Z" }],
		["a number as date", { at: 1_796_119_200, reason: "crash" }],
		["no reason", { at: REBOOT.at }],
		["an odd reason", { at: REBOOT.at, reason: 7 }],
		["text", "crash"],
	])("last restart is not known: %s", async (_name, lastReboot) => {
		const { answer } = await ask(
			{ body: {} },
			{ body: sandboxBody({ memoryGB: 8, lastReboot }) },
		);
		expect(answer()).toStrictEqual({ memoryBytes: 8_589_934_592 });
	});

	test.each([[null], [[]], ["7"], [{ sandbox: null }]])(
		"an answer of another shape is nothing known: %j",
		async (body) => {
			const { status, text } = await ask({ body }, { body });
			expect([status, text]).toEqual([200, "{}"]);
		},
	);
});
