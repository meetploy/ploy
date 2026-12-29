import { runInNewContext } from "node:vm";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createSandboxToken, SANDBOX_RUNTIME_CODE } from "@meetploy/shared";

import { SandboxManager, type SandboxRecord } from "./manager.js";
import { createSandboxRoutes } from "./routes.js";
import {
	START_CHECK_KEEP_MS,
	START_CHECK_TIMEOUT_KEEP_MS,
	START_CHECK_TIMEOUT_MS,
} from "./start-check.js";

import type { RuntimeStartCheck, SandboxRuntime } from "./runtime.js";
import type { SandboxNamespace, SandboxScope } from "@meetploy/shared";

const scope: SandboxScope = {
	organizationId: "org",
	projectId: "project",
	deploymentId: "deployment",
	bindingName: "SANDBOX",
	externalId: "",
};

const initialize = runInNewContext(
	`${SANDBOX_RUNTIME_CODE.replace("export function initializeSandbox", "function initializeSandbox")}\ninitializeSandbox;`,
	{ Response, AbortSignal },
) as (
	binding: string,
	service: { fetch: (url: string, init: RequestInit) => Promise<Response> },
	url: string,
	scope: SandboxScope,
	token: string,
) => SandboxNamespace;

const YES: RuntimeStartCheck = { canStart: true };
const unreachable = (detail: string): RuntimeStartCheck => ({
	canStart: false,
	reason: "unreachable",
	detail,
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** A provider that is asked (`asked`) and answers when told to (`answer`). */
function slowProvider() {
	const asked = deferred<AbortSignal>();
	const answer = deferred<RuntimeStartCheck>();
	const checkStart = vi.fn(async (signal: AbortSignal) => {
		asked.resolve(signal);
		return await answer.promise;
	});
	return { asked: asked.promise, answer: answer.resolve, checkStart };
}

/** The worker binding on the real routes and manager, with a fake provider. */
async function harness(
	patch: Partial<SandboxRuntime> = {},
	authorizeScope: (scope: SandboxScope) => Promise<boolean> = async () => true,
) {
	let row: SandboxRecord | null = null;
	const runtime = {
		name: "fixture",
		workdir: "/sandbox",
		procDir: "/proc",
		secretEnvFile: "/secret",
		isAvailable: vi.fn(async () => true),
		launch: vi.fn(async () => "handle"),
		state: vi.fn(async () => "running" as const),
		startedAt: vi.fn(async () => new Date(0)),
		exec: vi.fn(async () => ({ stdout: "ran", stderr: "", exitCode: 0 })),
		execStream: vi.fn(),
		execDetached: vi.fn(async () => {}),
		writeFile: vi.fn(async () => {}),
		stop: vi.fn(async () => {}),
		destroy: vi.fn(async () => {}),
		...patch,
	} satisfies SandboxRuntime;
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const manager = new SandboxManager({
		runtime,
		logger,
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
	const app = new Hono();
	app.route(
		"/v1/sandboxes",
		createSandboxRoutes(manager, { authorizeScope, logger }),
	);
	const fetch = async (url: string, init: RequestInit) =>
		await app.request(url, init);
	const binding = (token: string) =>
		initialize("SANDBOX", { fetch }, "http://sandbox/", scope, token);
	return {
		app,
		binding,
		logger,
		manager,
		runtime,
		sandbox: binding(await createSandboxToken("org", "project", "deployment")),
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv(
		"PLOY_AI_TOKEN_SECRET",
		"start-check-fixture-secret-longer-than-32-chars",
	);
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "");
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("env.<binding>.canStart()", () => {
	test("a provider that accepts starts is a yes", async () => {
		const { sandbox, runtime } = await harness({
			checkStart: vi.fn(async () => YES),
		});
		expect(await sandbox.canStart!()).toEqual({ canStart: true });
		expect(runtime.launch).not.toHaveBeenCalled();
		expect(runtime.isAvailable).not.toHaveBeenCalled();
	});

	test("a no carries only the coarse reason, never the provider's text", async () => {
		const { sandbox } = await harness({
			checkStart: async () => ({
				canStart: false,
				reason: "start_limit",
				detail: "day limit, 200 of 200",
			}),
		});
		expect(await sandbox.canStart!()).toEqual({
			canStart: false,
			reason: "start_limit",
		});
	});

	test("a provider that throws is a no", async () => {
		const { sandbox, logger } = await harness({
			checkStart: async () => {
				throw new Error("account secret-account is suspended");
			},
		});
		expect(await sandbox.canStart!()).toEqual({
			canStart: false,
			reason: "unreachable",
		});
		expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("secret");
	});

	test("a provider that does not answer in time is a no, and its call is ended", async () => {
		const { asked, checkStart } = slowProvider();
		const { sandbox } = await harness({ checkStart });
		const check = sandbox.canStart!();
		const signal = await asked;
		await vi.advanceTimersByTimeAsync(START_CHECK_TIMEOUT_MS - 1);
		expect(signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await check).toEqual({ canStart: false, reason: "unreachable" });
		expect(signal.aborted).toBe(true);
		expect(START_CHECK_TIMEOUT_MS).toBeLessThan(1500);
	});

	test.each([
		[true, { canStart: true }],
		[false, { canStart: false, reason: "unreachable" }],
	])(
		"a provider without start limits (Docker) that answers %s",
		async (isAvailable, expected) => {
			const { sandbox } = await harness({
				isAvailable: async () => isAvailable,
			});
			expect(await sandbox.canStart!()).toEqual(expected);
		},
	);

	test("many questions at once ask the provider once", async () => {
		const { answer, checkStart } = slowProvider();
		const allArrived = deferred<true>();
		let arrived = 0;
		const { sandbox } = await harness({ checkStart }, async () => {
			arrived++;
			if (arrived === 50) {
				allArrived.resolve(true);
			}
			return true;
		});
		const checks = Array.from({ length: 50 }, () => sandbox.canStart!());
		await allArrived.promise;
		await vi.advanceTimersByTimeAsync(0);
		answer(YES);
		expect(await Promise.all(checks)).toEqual(
			Array.from({ length: 50 }, () => ({ canStart: true })),
		);
		expect(checkStart).toHaveBeenCalledTimes(1);
	});

	test.each([
		["yes", YES, unreachable("HTTP 503")],
		["no", unreachable("HTTP 503"), YES],
	])(
		"a %s is kept for a minute, then asked again",
		async (_name, first, second) => {
			const checkStart = vi
				.fn<() => Promise<RuntimeStartCheck>>()
				.mockResolvedValueOnce(first)
				.mockResolvedValue(second);
			const { sandbox } = await harness({ checkStart });
			expect((await sandbox.canStart!()).canStart).toBe(first.canStart);
			await vi.advanceTimersByTimeAsync(START_CHECK_KEEP_MS - 1);
			expect((await sandbox.canStart!()).canStart).toBe(first.canStart);
			expect(checkStart).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect((await sandbox.canStart!()).canStart).toBe(second.canStart);
			expect(checkStart).toHaveBeenCalledTimes(2);
			expect(START_CHECK_KEEP_MS).toBe(60_000);
		},
	);

	test("a no from a timeout is kept for a few seconds only, then asked again", async () => {
		const checkStart = vi
			.fn<() => Promise<RuntimeStartCheck>>()
			.mockReturnValueOnce(new Promise(() => {}))
			.mockResolvedValueOnce(unreachable("HTTP 503"))
			.mockResolvedValue(YES);
		const { sandbox } = await harness({ checkStart });
		const slow = sandbox.canStart!();
		await vi.waitFor(() => expect(checkStart).toHaveBeenCalledTimes(1));
		await vi.advanceTimersByTimeAsync(START_CHECK_TIMEOUT_MS);
		const no = { canStart: false, reason: "unreachable" };
		expect(await slow).toEqual(no);
		await vi.advanceTimersByTimeAsync(
			START_CHECK_TIMEOUT_KEEP_MS - START_CHECK_TIMEOUT_MS - 1000,
		);
		expect(await sandbox.canStart!()).toEqual(no);
		expect(checkStart).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1000);
		expect(await sandbox.canStart!()).toEqual(no);
		expect(checkStart).toHaveBeenCalledTimes(2);

		// The second no is a real refusal with the same reason: kept for a minute.
		await vi.advanceTimersByTimeAsync(START_CHECK_KEEP_MS - 1);
		expect(await sandbox.canStart!()).toEqual(no);
		expect(checkStart).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(await sandbox.canStart!()).toEqual({ canStart: true });
		expect(checkStart).toHaveBeenCalledTimes(3);
		expect(START_CHECK_TIMEOUT_KEEP_MS).toBe(5000);
	});

	test("timeouts in a row are logged once", async () => {
		const checkStart = vi.fn(
			async () => await new Promise<RuntimeStartCheck>(() => {}),
		);
		const { sandbox, logger } = await harness({ checkStart });
		for (let asked = 1; asked <= 3; asked++) {
			const check = sandbox.canStart!();
			await vi.waitFor(() => expect(checkStart).toHaveBeenCalledTimes(asked));
			await vi.advanceTimersByTimeAsync(START_CHECK_TIMEOUT_KEEP_MS);
			expect((await check).canStart).toBe(false);
		}
		expect(logger.warn).toHaveBeenCalledTimes(1);
	});

	test("the minute counts from the question, not from a slow answer", async () => {
		const { asked, answer, checkStart } = slowProvider();
		const { sandbox } = await harness({ checkStart });
		const check = sandbox.canStart!();
		await asked;
		await vi.advanceTimersByTimeAsync(1000);
		answer(YES);
		await check;
		await vi.advanceTimersByTimeAsync(START_CHECK_KEEP_MS - 1000);
		await sandbox.canStart!();
		expect(checkStart).toHaveBeenCalledTimes(2);
	});

	test("logs the real reason once per change, not per question", async () => {
		const answers = [
			YES,
			unreachable("HTTP 503"),
			unreachable("HTTP 503"),
			unreachable("HTTP 401"),
			YES,
			YES,
		];
		const { sandbox, logger } = await harness({
			checkStart: async () => answers.shift()!,
		});
		for (let minute = 0; minute < 6; minute++) {
			await sandbox.canStart!();
			await sandbox.canStart!();
			await vi.advanceTimersByTimeAsync(START_CHECK_KEEP_MS);
		}
		expect(logger.warn.mock.calls).toEqual([
			[
				"Sandbox provider cannot start sandboxes",
				{ provider: "fixture", reason: "unreachable", detail: "HTTP 503" },
			],
			[
				"Sandbox provider cannot start sandboxes",
				{ provider: "fixture", reason: "unreachable", detail: "HTTP 401" },
			],
		]);
		expect(logger.info.mock.calls).toEqual([
			["Sandbox provider can start sandboxes again", { provider: "fixture" }],
		]);
	});

	test("a caller without the right is refused before the provider is asked", async () => {
		const checkStart = vi.fn(async () => YES);
		const { app, binding } = await harness({ checkStart });
		await expect(binding("forged.token").canStart!()).rejects.toThrow(
			"status 401",
		);
		const anonymous = await app.request("/v1/sandboxes/can-start", {
			method: "POST",
			body: JSON.stringify({ scope }),
		});
		expect(anonymous.status).toBe(401);
		const revoked = await harness({ checkStart }, async () => false);
		await expect(revoked.sandbox.canStart!()).rejects.toThrow("status 401");
		expect(checkStart).not.toHaveBeenCalled();
	});

	test("asks about the project of the signed token, like every other call", async () => {
		const authorizeScope = vi.fn(async (_scope: SandboxScope) => true);
		const { sandbox } = await harness({}, authorizeScope);
		await sandbox.canStart!();
		expect(authorizeScope).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ organizationId: "org", projectId: "project" }),
		);
	});

	test("an older service without the route is told apart from a no", async () => {
		const { manager } = await harness();
		const older = new Hono();
		for (const { method, path, handler } of createSandboxRoutes(manager)
			.routes) {
			if (path !== "/can-start") {
				older.on(method, `/v1/sandboxes${path}`, handler);
			}
		}
		const sandbox = initialize(
			"SANDBOX",
			{ fetch: async (url, init) => await older.request(url, init) },
			"http://sandbox/",
			scope,
			await createSandboxToken("org", "project"),
		);
		expect((await sandbox.get("task").inspect()).state).toBe("missing");
		await expect(sandbox.canStart!()).rejects.toMatchObject({
			code: "unsupported",
			message: "Sandbox can-start failed (status 404): 404 Not Found",
		});
	});

	test("starts, runs and inspects never ask, and a known no does not stop them", async () => {
		const checkStart = vi.fn(async () => unreachable("HTTP 503"));
		const { sandbox, manager, runtime } = await harness({ checkStart });
		const task = sandbox.get("task");
		expect((await task.exec("true")).stdout).toBe("ran");
		await manager.launch({ ...scope, externalId: "task" });
		await task.inspect();
		expect(checkStart).not.toHaveBeenCalled();

		expect((await sandbox.canStart!()).canStart).toBe(false);
		await task.destroy();
		expect((await task.exec("true")).stdout).toBe("ran");
		expect(runtime.launch).toHaveBeenCalledTimes(2);
		expect(checkStart).toHaveBeenCalledTimes(1);
		expect(runtime.isAvailable).not.toHaveBeenCalled();
	});
});
