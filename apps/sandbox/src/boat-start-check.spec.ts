import { createServer, type Server } from "node:http";

import { ResponseError, type BoatApi } from "@boatdev/sdk";
import { Hono } from "hono";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
	createSandboxRoutes,
	SandboxManager,
	type SandboxRecord,
} from "@meetploy/sandbox-core";

import { BoatRuntime } from "./boat-runtime.js";

import type { AddressInfo } from "node:net";

let server: Server | undefined;

afterEach(async () => {
	vi.unstubAllEnvs();
	if (server) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server!.close(() => resolve()));
		server = undefined;
	}
});

/** Asks the runtime against a local stand-in; `null` never answers. */
async function ask(
	answer: { status?: number; body: unknown } | null,
	options: { org?: string; signal?: AbortSignal } = {},
) {
	const requests: { url?: string; authorization?: string }[] = [];
	server = createServer((request, response) => {
		requests.push({
			url: request.url,
			authorization: request.headers.authorization,
		});
		if (answer) {
			response.writeHead(answer.status ?? 200, {
				"Content-Type": "application/json",
			});
			response.end(
				typeof answer.body === "string"
					? answer.body
					: JSON.stringify(answer.body),
			);
		}
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const check = await new BoatRuntime({
		apiKey: "synthetic-test-key",
		basePath: `http://127.0.0.1:${String(port)}`,
		org: options.org,
	}).checkStart(options.signal ?? new AbortController().signal);
	return { check, requests };
}

const starts = (minute: unknown, hour: unknown, day: unknown) => ({
	minute: { limit: 12, used: 1, remaining: minute },
	hour: { limit: 60, used: 1, remaining: hour },
	day: { limit: 200, used: 1, remaining: day },
});
const fine = { ok: true, type: "limits", canStart: true };

describe("BoatRuntime.checkStart", () => {
	test.each([
		["starts left", { ...fine, starts: starts(11, 59, 199) }],
		["only the minute used up", { ...fine, starts: starts(0, 30, 120) }],
		[
			"only the minute used up, which Boat itself reports as blocked",
			{ ...fine, canStart: false, starts: starts(0, 30, 120) },
		],
		["no start numbers", fine],
		["no fields at all", {}],
		["an account without limits", { ...fine, starts: { unlimited: true } }],
		["windows that are null", { ...fine, starts: { hour: null, day: null } }],
		["odd windows", { ...fine, starts: { hour: "none", day: 7 } }],
		["odd numbers", { ...fine, starts: starts("0", null, "none") }],
	])("yes: %s", async (_name, body) => {
		expect((await ask({ body })).check).toEqual({ canStart: true });
	});

	test.each([
		["hour", starts(3, 0, 120)],
		["day", starts(3, 10, 0)],
		["day", starts(0, 0, 0)],
		["day", starts(3, 10, -2)],
	])("no: the %s is used up", async (window, usage) => {
		const { check } = await ask({
			body: { ...fine, canStart: false, starts: usage },
		});
		expect(check).toEqual({
			canStart: false,
			reason: "start_limit",
			detail: `${window} start limit used up`,
		});
	});

	test.each([
		[
			"a blocked account",
			200,
			{ ...fine, canStart: false, startBlockedReason: "payment_required" },
			"provider blocks starts (payment_required)",
		],
		[
			"a blocked account with free text",
			200,
			{ ...fine, canStart: false, startBlockedReason: "Pay for Acme Inc." },
			"provider blocks starts",
		],
		[
			"an error with status 200",
			200,
			{ ok: false },
			"provider reports an error",
		],
		["null", 200, null, "empty answer"],
		["not JSON", 200, "<html>Acme</html>", "no usable answer (SyntaxError)"],
		["a wrong key", 401, { code: "invalid_key" }, "HTTP 401"],
		[
			"a blocked key",
			403,
			{ code: "api_key_action_forbidden" },
			"HTTP 403 api_key_action_forbidden",
		],
		[
			"too many requests",
			429,
			{ code: "rate_limited" },
			"HTTP 429 rate_limited",
		],
		["a server error", 503, "Service of Acme is down", "HTTP 503"],
	])("no: %s", async (_name, status, body, detail) => {
		expect((await ask({ status, body })).check).toEqual({
			canStart: false,
			reason: "unreachable",
			detail,
		});
	});

	test("no: nothing listens", async () => {
		await expect(
			new BoatRuntime({
				apiKey: "synthetic-test-key",
				basePath: "http://127.0.0.1:9",
			}).checkStart(new AbortController().signal),
		).resolves.toMatchObject({ canStart: false, reason: "unreachable" });
	});

	test("no: the caller's time limit ends a call that hangs", async () => {
		const { check } = await ask(null, { signal: AbortSignal.timeout(50) });
		expect(check).toEqual({
			canStart: false,
			reason: "unreachable",
			detail: "no usable answer (TimeoutError)",
		});
	});

	test("reads the limits of the wallet that starts are billed to", async () => {
		const { requests } = await ask({ body: fine }, { org: "wallet" });
		expect(requests).toEqual([
			{ url: "/limits?org=wallet", authorization: "Bearer synthetic-test-key" },
		]);
	});
});

test("a start goes through while the limits call fails", async () => {
	const limits = vi.fn(async () => {
		throw new ResponseError(Response.json({}, { status: 503 }));
	});
	const create = vi.fn(async () => ({ sandbox: { id: "bx_newnewne" } }));
	const api = {
		limits,
		create,
		get: async () => ({ sandbox: { state: "ready" } }),
		update: async () => ({}),
		command: async () => ({
			stdout: "out",
			stderr: "",
			success: true,
			exitCode: 0,
			timedOut: false,
		}),
	} as unknown as BoatApi;
	let row: SandboxRecord | null = null;
	const manager = new SandboxManager({
		runtime: new BoatRuntime({ api }),
		logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		prepareLaunch: async () => ({ env: {} }),
		store: {
			find: async () => row,
			create: async (_scope, init) =>
				(row = {
					id: "record",
					externalId: "task",
					containerId: null,
					status: "provisioning",
					volumeName: init.volumeName,
					image: init.image,
					lastActiveAt: new Date(),
				}),
			update: async (_id, change) => (row = { ...row!, ...change }),
			touch: async () => {},
		},
	});
	const app = new Hono().route("/", createSandboxRoutes(manager));
	const post = async (path: string) => {
		const response = await app.request(path, {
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
		return { status: response.status, body: (await response.json()) as object };
	};

	expect(await post("/can-start")).toEqual({
		status: 200,
		body: { canStart: false, reason: "unreachable" },
	});
	expect(await post("/task/launch")).toMatchObject({
		status: 200,
		body: { status: "running" },
	});
	expect(create).toHaveBeenCalledOnce();
	expect(limits).toHaveBeenCalledOnce();
});
