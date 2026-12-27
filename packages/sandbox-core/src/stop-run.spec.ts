import { runInNewContext } from "node:vm";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createSandboxToken, SANDBOX_RUNTIME_CODE } from "@meetploy/shared";

import { PRIVATE_EXECUTION_SANDBOX_PREFIX } from "./execution-ledger.js";
import {
	SandboxManager,
	type SandboxRecord,
	type SandboxStore,
} from "./manager.js";
import { createSandboxRoutes } from "./routes.js";

import type { SandboxInspectionState, SandboxRuntime } from "./runtime.js";
import type { SandboxClient, SandboxScope } from "@meetploy/shared";

const STATIC_TOKEN = "stop-fixture-static-token";
const scope: SandboxScope = {
	organizationId: "org",
	projectId: "project",
	deploymentId: "deployment",
	bindingName: "SANDBOX",
	externalId: "task",
};
type Client = SandboxClient & { stop: NonNullable<SandboxClient["stop"]> };

const initialize = runInNewContext(
	`${SANDBOX_RUNTIME_CODE.replace("export function initializeSandbox", "function initializeSandbox")}\ninitializeSandbox;`,
	{ Response, AbortSignal },
) as (
	binding: string,
	service: { fetch: (url: string, init: RequestInit) => Promise<Response> },
	url: string,
	scope: Omit<SandboxScope, "externalId">,
	token?: string,
) => { get: (id: string) => Client };

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** The worker binding on the real routes and manager, with a fake provider. */
async function harness(
	options: {
		/** `null`: no record. */
		record?: Partial<SandboxRecord> | null;
		state?: SandboxInspectionState;
		authorizeScope?: (scope: SandboxScope) => Promise<boolean>;
		/** A store that cannot tell a stop and a command apart. */
		isOldStore?: boolean;
	} = {},
) {
	let row: SandboxRecord | null =
		options.record === null
			? null
			: {
					id: "record",
					externalId: "task",
					containerId: "secret-handle",
					status: "running",
					volumeName: "volume",
					image: "image",
					lastActiveAt: new Date(1000),
					sleepAfterS: 600,
					...options.record,
				};
	let state = options.state ?? "running";
	// Every use gets a time of its own, whatever the clock of the test says.
	let clock = 2000;
	const now = () => new Date((clock += 1));
	const runtime = {
		name: "fixture",
		workdir: "/sandbox",
		procDir: "/proc",
		secretEnvFile: "/secret",
		isAvailable: vi.fn(async () => true),
		launch: vi.fn(async () => {
			state = "running";
			return "secret-handle";
		}),
		state: vi.fn(async () =>
			state === "running" ? ("running" as const) : ("exited" as const),
		),
		inspectState: vi.fn(async () => state),
		startedAt: vi.fn(async () => new Date(0)),
		exec: vi.fn(async () => {
			if (state !== "running") {
				throw new Error("the command met a machine that does not run");
			}
			return { stdout: "ran", stderr: "", exitCode: 0 };
		}),
		execStream: vi.fn(),
		execDetached: vi.fn(async () => {}),
		writeFile: vi.fn(async () => {}),
		stop: vi.fn(async (_handle: string) => {
			state = "transitioning";
		}),
		destroy: vi.fn(async () => {
			state = "missing";
		}),
	} satisfies SandboxRuntime;
	// Like the database store: a second caller is refused, not queued.
	let isLocked = false;
	const store = {
		withLifecycleLock: vi.fn(async (_scope, run) => {
			if (isLocked) {
				throw new Error("Sandbox lifecycle operation in progress; retry later");
			}
			isLocked = true;
			try {
				return await run();
			} finally {
				isLocked = false;
			}
		}) as NonNullable<SandboxStore["withLifecycleLock"]>,
		find: vi.fn(async (asked: SandboxScope) =>
			asked.projectId === "project" && asked.externalId === "task" ? row : null,
		),
		create: vi.fn(async () => {
			throw new Error("nothing here creates a record");
		}),
		update: vi.fn(
			async (_id: string, change: Partial<SandboxRecord>) =>
				(row = { ...row!, lastActiveAt: now(), ...change }),
		),
		touch: vi.fn(async () => {
			row = { ...row!, lastActiveAt: now() };
		}),
		listIdle: async () => (row?.status === "running" ? [row] : []),
		...(options.isOldStore
			? {}
			: {
					runs: {
						touch: vi.fn(async () => {
							if (row?.status !== "running") {
								return false;
							}
							row = { ...row, lastActiveAt: now() };
							return true;
						}),
						moveStatus: vi.fn<NonNullable<SandboxStore["runs"]>["moveStatus"]>(
							async (_id, from, to, only) => {
								if (
									row?.status !== from ||
									(only &&
										row.lastActiveAt.getTime() !== only.lastActiveAt.getTime())
								) {
									return false;
								}
								row = { ...row, status: to };
								return true;
							},
						),
					},
				}),
	} satisfies SandboxStore;
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	/** One replica of the service; all of them share the store and its lock. */
	const replica = () =>
		new SandboxManager({
			runtime,
			logger,
			store,
			prepareLaunch: async () => ({ env: {} }),
		});
	const manager = replica();
	const app = new Hono().route(
		"/v1/sandboxes",
		createSandboxRoutes(manager, {
			authorizeScope: options.authorizeScope ?? (async () => true),
			logger,
		}),
	);
	const task = (token?: string, id = "task", target = app) =>
		initialize(
			"SANDBOX",
			{ fetch: async (url, init) => await target.request(url, init) },
			"http://sandbox/",
			scope,
			token,
		).get(id);
	const token = await createSandboxToken("org", "project", "deployment");
	const sandbox = task(token);
	return {
		logger,
		manager,
		replica,
		runtime,
		store,
		task,
		token,
		sandbox,
		record: () => row,
		is: (next: SandboxInspectionState) => (state = next),
		run: async () => (await sandbox.inspect({ run: true })).run!,
	};
}

beforeEach(() => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv(
		"PLOY_AI_TOKEN_SECRET",
		"stop-fixture-secret-longer-than-32-characters",
	);
	vi.stubEnv("SANDBOX_AUTH_TOKEN", STATIC_TOKEN);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("inspect({ run: true })", () => {
	test("names the run and changes nothing", async () => {
		const { record, run, runtime, store } = await harness();
		const before = structuredClone(record());
		const first = await run();
		expect(first).toMatch(/^[\w-]{43}$/);
		expect(await run()).toBe(first);
		expect(record()).toEqual(before);
		expect(store.touch).not.toHaveBeenCalled();
		expect(runtime.launch).not.toHaveBeenCalled();
	});

	test("an app that does not ask gets the answer it always got", async () => {
		const { sandbox } = await harness();
		expect(Object.keys(await sandbox.inspect())).toEqual([
			"state",
			"knownStopped",
			"reservation",
			"process",
			"markerPresent",
		]);
	});

	test("a command, a file operation and a resume each make it another run", async () => {
		const { is, run, sandbox } = await harness();
		const runs = [await run()];
		await sandbox.exec("true");
		runs.push(await run());
		await sandbox.setEnvVars({ A: "1" });
		await sandbox.writeFile("/a", "x");
		runs.push(await run());
		is("stopped");
		await sandbox.exec("true");
		runs.push(await run());
		expect(new Set(runs).size).toBe(4);
	});

	test.each<[string, Parameters<typeof harness>[0]]>([
		["a stopped machine", { state: "stopped" }],
		["a machine on its way", { state: "transitioning" }],
		["a start under way", { record: { status: "provisioning" } }],
		[
			"a protected lease",
			{ record: { protectedLease: {} as SandboxRecord["protectedLease"] } },
		],
		["a store without the changes it needs", { isOldStore: true }],
	])("%s has none", async (_name, options) => {
		const { sandbox } = await harness(options);
		expect(await sandbox.inspect({ run: true })).not.toHaveProperty("run");
	});
});

describe("stop({ run })", () => {
	test("stops the machine, deletes nothing, and the next command resumes it", async () => {
		const { is, record, run, runtime, sandbox } = await harness();
		const { lastActiveAt } = record()!;
		expect(await sandbox.stop({ run: await run() })).toEqual({
			outcome: "accepted",
		});
		expect(runtime.stop).toHaveBeenCalledExactlyOnceWith("secret-handle");
		expect(runtime.destroy).not.toHaveBeenCalled();
		expect(record()).toMatchObject({
			status: "stopped",
			containerId: "secret-handle",
			lastActiveAt,
		});
		is("stopped");
		expect(await sandbox.inspect()).toMatchObject({ knownStopped: true });
		expect((await sandbox.exec("true")).stdout).toBe("ran");
		expect(runtime.launch).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ previousHandle: "secret-handle" }),
		);
		expect(record()?.status).toBe("running");
	});

	test("asked twice: the second one stops nothing", async () => {
		const { is, run, runtime, sandbox } = await harness();
		const old = await run();
		expect(await sandbox.stop({ run: old })).toEqual({ outcome: "accepted" });
		expect(await sandbox.stop({ run: old })).toEqual({ outcome: "accepted" });
		is("stopped");
		expect(await sandbox.stop({ run: old })).toEqual({
			outcome: "already_stopped",
		});
		expect(runtime.stop).toHaveBeenCalledOnce();
	});

	test("an old call never hits a sandbox that was used or continued since", async () => {
		const { is, run, runtime, sandbox } = await harness();
		const old = await run();
		await sandbox.exec("true");
		expect(await sandbox.stop({ run: old })).toEqual({ outcome: "refused" });
		const beforeStop = await run();
		await sandbox.stop({ run: beforeStop });
		is("stopped");
		await sandbox.exec("continued");
		for (const stale of [old, beforeStop, "made-up"]) {
			expect(await sandbox.stop({ run: stale })).toEqual({
				outcome: "refused",
			});
		}
		expect(runtime.stop).toHaveBeenCalledOnce();
		expect((await sandbox.inspect()).state).toBe("running");
	});

	test.each<[string, Parameters<typeof harness>[0], string]>([
		["no record", { record: null }, "not_found"],
		["destroyed", { record: { status: "destroyed" } }, "not_found"],
		["no machine", { record: { containerId: null } }, "not_found"],
		["gone at the provider", { state: "missing" }, "not_found"],
		["deleted at the provider", { state: "destroyed" }, "not_found"],
		["stopped by the idle time", { state: "stopped" }, "already_stopped"],
		["not readable", { state: "unknown" }, "unclear"],
		["starting", { record: { status: "provisioning" } }, "refused"],
		["starting at the provider", { state: "transitioning" }, "refused"],
		[
			"being created",
			{
				record: {
					creationAttempt: {
						allocatedHandle: null,
					} as SandboxRecord["creationAttempt"],
				},
			},
			"refused",
		],
		[
			"a protected lease",
			{ record: { protectedLease: {} as SandboxRecord["protectedLease"] } },
			"refused",
		],
		["a store without the changes it needs", { isOldStore: true }, "refused"],
	])("%s: %3$s", async (_name, options, outcome) => {
		const { run, runtime, sandbox } = await harness();
		const fitting = await run();
		expect(runtime.stop).not.toHaveBeenCalled();
		const other = await harness(options);
		expect(await other.sandbox.stop({ run: fitting })).toEqual({ outcome });
		expect(other.runtime.stop).not.toHaveBeenCalled();
		expect(other.runtime.destroy).not.toHaveBeenCalled();
		await sandbox.stop({ run: fitting });
		expect(runtime.stop).toHaveBeenCalledOnce();
	});

	test("while a start holds the lock it is refused", async () => {
		const { is, replica, run, runtime, sandbox } = await harness();
		const old = await run();
		is("stopped");
		const launching = deferred();
		const go = deferred();
		runtime.launch.mockImplementationOnce(async () => {
			launching.resolve();
			await go.promise;
			is("running");
			return "secret-handle";
		});
		const continued = replica().exec(scope, "true");
		await launching.promise;
		expect(await sandbox.stop({ run: old })).toEqual({ outcome: "refused" });
		go.resolve();
		expect((await continued).stdout).toBe("ran");
		expect(runtime.stop).not.toHaveBeenCalled();
	});

	test("a command that comes between the check and the stop wins", async () => {
		const { replica, run, runtime, sandbox, store } = await harness();
		const old = await run();
		const move = store.runs!.moveStatus.getMockImplementation()!;
		store.runs!.moveStatus.mockImplementationOnce(async (...change) => {
			await replica().exec(scope, "true");
			return await move(...change);
		});
		expect(await sandbox.stop({ run: old })).toEqual({ outcome: "refused" });
		expect(runtime.stop).not.toHaveBeenCalled();
	});

	test("a command that comes too late never runs on the stopping machine", async () => {
		const { is, record, replica, run, runtime, sandbox } = await harness();
		const other = replica();
		const old = await run();
		const seenRunning = deferred();
		const go = deferred();
		// It has read the record and seen the machine run; then the stop comes.
		runtime.state.mockImplementationOnce(async () => {
			seenRunning.resolve();
			await go.promise;
			return "running";
		});
		const command = other.exec(scope, "true");
		await seenRunning.promise;
		runtime.stop.mockImplementationOnce(async () => {
			go.resolve();
			await expect(command).rejects.toThrow("in progress; retry later");
			is("transitioning");
		});
		expect(await sandbox.stop({ run: old })).toEqual({ outcome: "accepted" });
		expect(runtime.exec).not.toHaveBeenCalled();
		expect(record()?.status).toBe("stopped");
	});

	test("the provider fails: unclear, and the idle time goes on where it was", async () => {
		vi.useFakeTimers({ now: 700_000 });
		const { is, logger, manager, record, run, runtime, sandbox } =
			await harness();
		const before = structuredClone(record());
		runtime.stop.mockRejectedValueOnce(new Error("private provider text"));
		expect(await sandbox.stop({ run: await run() })).toEqual({
			outcome: "unclear",
		});
		expect(record()).toEqual(before);
		expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(
			/private provider text|secret-handle/,
		);
		runtime.exec.mockResolvedValueOnce({
			stdout: "",
			stderr: "",
			exitCode: 0,
		});
		expect(await manager.suspendIdle()).toBe(1);
		is("stopped");
		expect(record()?.status).toBe("sleeping");
	});

	test("the provider's answer is lost, but the machine does stop: accepted", async () => {
		const { is, record, run, runtime, sandbox } = await harness();
		runtime.stop.mockImplementationOnce(async () => {
			is("transitioning");
			throw new Error("connection lost");
		});
		expect(await sandbox.stop({ run: await run() })).toEqual({
			outcome: "accepted",
		});
		expect(record()?.status).toBe("stopped");
	});

	test("an error of our own is unclear to the app", async () => {
		const { run, sandbox, store } = await harness();
		const old = await run();
		store.find.mockRejectedValueOnce(new Error("database down"));
		expect(await sandbox.stop({ run: old })).toEqual({ outcome: "unclear" });
	});

	test("a caller without the right is refused before anything is read", async () => {
		const { run, runtime, store, task, token } = await harness();
		const old = await run();
		store.find.mockClear();
		for (const refused of [
			task("forged.token"),
			task(),
			task(token, `${PRIVATE_EXECUTION_SANDBOX_PREFIX}attempt`),
			task(STATIC_TOKEN, `${PRIVATE_EXECUTION_SANDBOX_PREFIX}attempt`),
			task(token, "ploy-build:project:build"),
		]) {
			await expect(refused.stop({ run: old })).rejects.toThrow(
				"Sandbox stop failed (status 401)",
			);
		}
		expect(store.find).not.toHaveBeenCalled();
		const revoked = await harness({ authorizeScope: async () => false });
		await expect(revoked.sandbox.stop({ run: old })).rejects.toThrow(
			"status 401",
		);
		expect(runtime.stop).not.toHaveBeenCalled();
	});

	test("another project learns only that it has no such sandbox", async () => {
		const { run, runtime, store, task } = await harness();
		const old = await run();
		store.find.mockClear();
		const foreign = task(await createSandboxToken("other", "other-project"));
		// The body still names "project"; only the signed project counts.
		expect(await foreign.stop({ run: old })).toEqual({ outcome: "not_found" });
		expect(store.find).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ projectId: "other-project" }),
		);
		expect(runtime.stop).not.toHaveBeenCalled();
	});

	test("an older service stops nothing, although it has a stop of its own", async () => {
		const { manager, run, runtime, task, token } = await harness();
		const old = await run();
		const older = new Hono();
		for (const { method, path, handler } of createSandboxRoutes(manager)
			.routes) {
			if (!path.endsWith("/stop-run")) {
				older.on(method, `/v1/sandboxes${path}`, handler);
			}
		}
		const sandbox = task(token, "task", older);
		expect((await sandbox.inspect()).state).toBe("running");
		await expect(sandbox.stop({ run: old })).rejects.toMatchObject({
			code: "unsupported",
		});
		expect(runtime.stop).not.toHaveBeenCalled();
	});
});
