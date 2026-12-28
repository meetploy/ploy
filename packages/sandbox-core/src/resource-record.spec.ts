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

import type { SandboxRuntime } from "./runtime.js";
import type { SandboxClient, SandboxScope } from "@meetploy/shared";

type Ask = (
	handle: string,
	signal: AbortSignal,
) => Promise<{ memoryBytes?: number }>;

const STATIC_TOKEN = "resource-record-fixture-static-token";
const scope: SandboxScope = {
	organizationId: "org",
	projectId: "project",
	deploymentId: "deployment",
	bindingName: "SANDBOX",
	externalId: "task",
};
const ANSWER = { memoryBytes: 8_589_934_592 };

const initialize = runInNewContext(
	`${SANDBOX_RUNTIME_CODE.replace("export function initializeSandbox", "function initializeSandbox")}\ninitializeSandbox;`,
	{ Response, AbortSignal },
) as (
	binding: string,
	service: { fetch: (url: string, init: RequestInit) => Promise<Response> },
	url: string,
	scope: Omit<SandboxScope, "externalId">,
	token?: string,
) => {
	get: (
		id: string,
	) => SandboxClient & { resourceRecord: () => Promise<unknown> };
};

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
	const answer = deferred<{ memoryBytes?: number }>();
	const ask = vi.fn<Ask>(async (_handle, signal) => {
		asked.resolve(signal);
		return await answer.promise;
	});
	return { asked: asked.promise, answer: answer.resolve, ask };
}

/** The worker binding on the real routes and manager, with a fake provider. */
async function harness(
	options: {
		ask?: Ask;
		/** `null`: no record. */
		record?: Partial<SandboxRecord> | null;
		destroy?: () => Promise<void>;
		authorizeScope?: (scope: SandboxScope) => Promise<boolean>;
	} = {},
) {
	let row: SandboxRecord | null =
		options.record === null
			? null
			: {
					id: "record",
					externalId: "task",
					containerId: "handle",
					status: "running",
					volumeName: "volume",
					image: "image",
					lastActiveAt: new Date(0),
					...options.record,
				};
	const base = {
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
		destroy: vi.fn(options.destroy ?? (async () => {})),
	} satisfies SandboxRuntime;
	const runtime = {
		...base,
		...(options.ask ? { resourceRecord: options.ask } : {}),
	};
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
			throw new Error("the question must not create a record");
		}),
		update: vi.fn(
			async (_id: string, change: Partial<SandboxRecord>) =>
				(row = { ...row!, ...change }),
		),
		touch: vi.fn(async () => {}),
	} satisfies SandboxStore;
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const manager = new SandboxManager({
		runtime,
		logger,
		store,
		prepareLaunch: async () => ({ env: {} }),
	});
	const app = new Hono().route(
		"/v1/sandboxes",
		createSandboxRoutes(manager, {
			authorizeScope: options.authorizeScope ?? (async () => true),
			logger,
		}),
	);
	const fetch = async (url: string, init: RequestInit) =>
		await app.request(url, init);
	const task = (token?: string, id = "task") =>
		initialize("SANDBOX", { fetch }, "http://sandbox/", scope, token).get(id);
	return {
		logger,
		manager,
		runtime,
		store,
		record: () => row,
		task,
		sandbox: task(await createSandboxToken("org", "project", "deployment")),
	};
}

beforeEach(() => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv(
		"PLOY_AI_TOKEN_SECRET",
		"resource-record-fixture-secret-longer-than-32-chars",
	);
	vi.stubEnv("SANDBOX_AUTH_TOKEN", STATIC_TOKEN);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("env.<binding>.get(id).resourceRecord()", () => {
	test("asks about the sandbox's machine and changes nothing", async () => {
		const ask = vi.fn<Ask>(async () => ANSWER);
		const { record, runtime, sandbox, store } = await harness({ ask });
		const before = structuredClone(record());
		expect(await sandbox.resourceRecord()).toEqual(ANSWER);
		expect(ask).toHaveBeenCalledExactlyOnceWith(
			"handle",
			expect.any(AbortSignal),
		);
		expect(record()).toEqual(before);
		expect(store.withLifecycleLock).not.toHaveBeenCalled();
		expect(store.touch).not.toHaveBeenCalled();
		expect(store.update).not.toHaveBeenCalled();
		expect(runtime.launch).not.toHaveBeenCalled();
		expect(runtime.exec).not.toHaveBeenCalled();
	});

	test("a sleeping sandbox answers and stays asleep", async () => {
		const ask = vi.fn<Ask>(async () => ANSWER);
		const { record, runtime, sandbox } = await harness({
			ask,
			record: { status: "sleeping" },
		});
		expect(await sandbox.resourceRecord()).toEqual(ANSWER);
		expect(record()?.status).toBe("sleeping");
		expect(runtime.launch).not.toHaveBeenCalled();
	});

	test.each<[string, Partial<SandboxRecord> | null]>([
		["no record", null],
		["a destroyed sandbox", { status: "destroyed" }],
		["a sandbox without a machine", { containerId: null }],
		[
			"a protected lease",
			{ protectedLease: {} as SandboxRecord["protectedLease"] },
		],
	])("%s: nothing known, the provider is not asked", async (_name, record) => {
		const ask = vi.fn<Ask>(async () => ANSWER);
		const { sandbox } = await harness({ ask, record });
		expect(await sandbox.resourceRecord()).toEqual({});
		expect(ask).not.toHaveBeenCalled();
	});

	test("a provider without the question (Docker): nothing known", async () => {
		const { runtime, sandbox } = await harness();
		expect(await sandbox.resourceRecord()).toEqual({});
		expect(runtime.state).not.toHaveBeenCalled();
	});

	test("after 4 s the provider's requests are ended, and what it has goes out", async () => {
		vi.useFakeTimers();
		const asked = deferred<AbortSignal>();
		const { sandbox } = await harness({
			ask: async (_handle, signal) => {
				asked.resolve(signal);
				await new Promise((resolve) =>
					signal.addEventListener("abort", resolve),
				);
				return ANSWER;
			},
		});
		const question = sandbox.resourceRecord();
		const signal = await asked.promise;
		await vi.advanceTimersByTimeAsync(3999);
		expect(signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(signal.aborted).toBe(true);
		expect(await question).toEqual(ANSWER);
	});

	test("a question that hangs holds up neither inspect nor destroy", async () => {
		const { answer, ask, asked } = slowProvider();
		const { record, sandbox } = await harness({ ask });
		const question = sandbox.resourceRecord();
		await asked;
		expect((await sandbox.inspect()).state).toBe("running");
		await sandbox.destroy();
		expect(record()).toMatchObject({ status: "destroyed", containerId: null });
		answer(ANSWER);
		expect(await question).toEqual(ANSWER);
		expect(record()).toMatchObject({ status: "destroyed", containerId: null });
	});

	test("answers while destroy holds the lock, and no longer after it", async () => {
		const started = deferred<true>();
		const finish = deferred<true>();
		const ask = vi.fn<Ask>(async () => ANSWER);
		const { sandbox } = await harness({
			ask,
			destroy: async () => {
				started.resolve(true);
				await finish.promise;
			},
		});
		const destroyed = sandbox.destroy();
		await started.promise;
		expect(await sandbox.resourceRecord()).toEqual(ANSWER);
		finish.resolve(true);
		await destroyed;
		expect(await sandbox.resourceRecord()).toEqual({});
		expect(ask).toHaveBeenCalledOnce();
	});

	test("destroy, inspect and exec never ask", async () => {
		const ask = vi.fn<Ask>(async () => ANSWER);
		const { sandbox } = await harness({ ask });
		await sandbox.exec("true");
		await sandbox.inspect();
		await sandbox.destroy();
		expect(ask).not.toHaveBeenCalled();
	});

	test("a caller without the right is refused before the provider is asked", async () => {
		const ask = vi.fn<Ask>(async () => ANSWER);
		const { task } = await harness({ ask });
		const signed = await createSandboxToken("org", "project");
		for (const refused of [
			task("forged.token"),
			task(),
			task(signed, `${PRIVATE_EXECUTION_SANDBOX_PREFIX}attempt`),
			task(STATIC_TOKEN, `${PRIVATE_EXECUTION_SANDBOX_PREFIX}attempt`),
			task(signed, "ploy-build:project:build"),
		]) {
			await expect(refused.resourceRecord()).rejects.toThrow(
				"Sandbox resource-record failed (status 401)",
			);
		}
		const revoked = await harness({ ask, authorizeScope: async () => false });
		await expect(revoked.sandbox.resourceRecord()).rejects.toThrow(
			"status 401",
		);
		expect(ask).not.toHaveBeenCalled();
	});

	test("another project's token never reaches this sandbox, whatever the body says", async () => {
		const ask = vi.fn<Ask>(async () => ANSWER);
		const { store, task } = await harness({ ask });
		const foreign = task(await createSandboxToken("other", "other-project"));
		// The body still names "project"; only the signed project counts.
		expect(await foreign.resourceRecord()).toEqual({});
		expect(store.find).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ projectId: "other-project" }),
		);
		expect(ask).not.toHaveBeenCalled();
	});

	test("an older service without the route is told apart from an answer", async () => {
		const { manager } = await harness();
		const older = new Hono();
		for (const { method, path, handler } of createSandboxRoutes(manager)
			.routes) {
			if (!path.endsWith("/resource-record")) {
				older.on(method, `/v1/sandboxes${path}`, handler);
			}
		}
		const sandbox = initialize(
			"SANDBOX",
			{ fetch: async (url, init) => await older.request(url, init) },
			"http://sandbox/",
			scope,
			await createSandboxToken("org", "project"),
		).get("task");
		expect((await sandbox.inspect()).state).toBe("running");
		await expect(sandbox.resourceRecord()).rejects.toMatchObject({
			code: "unsupported",
			message: "Sandbox resource-record failed (status 404): 404 Not Found",
		});
	});
});
