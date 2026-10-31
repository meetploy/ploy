import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, test, vi } from "vitest";

import { SandboxManager, type SandboxRecord } from "./manager.js";

import type { SandboxRuntime } from "./runtime.js";

const run = promisify(execFile);
const roots: string[] = [];
const scope = {
	organizationId: "org",
	projectId: "project",
	bindingName: "Sandbox",
	externalId: "task",
};

afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "ploy-process-start-"));
	roots.push(root);
	const record: SandboxRecord = {
		id: "record",
		externalId: "task",
		containerId: "container",
		status: "running",
		volumeName: "volume",
		image: "image",
		lastActiveAt: new Date(),
	};
	const runtime: SandboxRuntime = {
		name: "local-test",
		workdir: root,
		procDir: join(root, "processes"),
		secretEnvFile: join(root, "secret.env"),
		isAvailable: async () => true,
		launch: async () => "container",
		state: async () => "running",
		startedAt: async () => null,
		exec: async (_handle, command, options) => {
			try {
				const { stdout, stderr } = await run("sh", ["-c", command], {
					cwd: options?.cwd ?? root,
					env: { ...process.env, ...options?.env },
				});
				return { stdout, stderr, exitCode: 0 };
			} catch (error) {
				const failure = error as Error & {
					stdout?: string;
					stderr?: string;
					code?: number;
				};
				return {
					stdout: failure.stdout ?? "",
					stderr: failure.stderr ?? "",
					exitCode: failure.code ?? 1,
				};
			}
		},
		execDetached: async (_handle, command, options) => {
			await run("sh", ["-c", command.replace("setsid sh ", "sh ")], {
				cwd: options?.cwd ?? root,
				env: { ...process.env, ...options?.env },
			});
		},
		execStream: () => {
			throw new Error("Unused test method");
		},
		writeFile: async (_handle, path, content) => {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, content);
		},
		stop: async () => {},
		destroy: async () => {},
	};
	const manager = () => {
		const manager = new SandboxManager({
			runtime,
			prepareLaunch: async () => ({ env: {} }),
			store: {
				find: async () => record,
				create: async () => record,
				update: async () => record,
				touch: async () => {},
			},
		});
		vi.spyOn(manager, "ensureRunning").mockResolvedValue(record);
		return manager;
	};
	return { root, runtime, manager, record };
}

describe("idempotent detached starts", () => {
	test("repeated caller-chosen process id executes once across manager restarts", async () => {
		const f = await fixture();
		const command = "printf x >> count";
		const first = await f
			.manager()
			.startProcess(scope, command, { processId: "task-1" });
		const second = await f
			.manager()
			.startProcess(scope, command, { processId: "task-1" });
		expect(first.id).toBe("task-1");
		expect(second.id).toBe(first.id);
		expect(await readFile(join(f.root, "count"), "utf8")).toBe("x");
	});
});

describe("detached launch fault recovery", () => {
	test("lost provider acknowledgement does not duplicate a completed command", async () => {
		const f = await fixture();
		const deliver = f.runtime.execDetached;
		vi.spyOn(f.runtime, "execDetached").mockImplementationOnce(
			async (...args) => {
				await deliver(...args);
				throw new Error("lost acknowledgement");
			},
		);
		await expect(
			f
				.manager()
				.startProcess(scope, "printf x >> count", { processId: "lost-ack" }),
		).rejects.toMatchObject({ code: "process_uncertain" });
		const process = await f
			.manager()
			.startProcess(scope, "printf x >> count", { processId: "lost-ack" });
		expect(process.status).toBe("completed");
		expect(process.exitCode).toBe(0);
		expect(await readFile(join(f.root, "count"), "utf8")).toBe("x");
	});

	test("concurrent independent managers claim the command once", async () => {
		const f = await fixture();
		const start = () =>
			f
				.manager()
				.startProcess(scope, "printf x >> count", { processId: "concurrent" });
		const outcomes = await Promise.allSettled([
			start(),
			start(),
			start(),
			start(),
		]);
		expect(outcomes.some((outcome) => outcome.status === "fulfilled")).toBe(
			true,
		);
		expect((await start()).id).toBe("concurrent");
		expect(await readFile(join(f.root, "count"), "utf8")).toBe("x");
	});

	test.each(["command", "cwd", "env"])(
		"rejects conflicting %s without running it",
		async (field) => {
			const f = await fixture();
			await f.manager().startProcess(scope, "printf x >> count", {
				processId: "conflict",
				env: { TEST_VALUE: "one" },
			});
			await expect(
				f
					.manager()
					.startProcess(
						scope,
						field === "command" ? "printf y >> count" : "printf x >> count",
						{
							processId: "conflict",
							cwd: field === "cwd" ? "/" : undefined,
							env: { TEST_VALUE: field === "env" ? "two" : "one" },
						},
					),
			).rejects.toMatchObject({ code: "process_conflict" });
			expect(await readFile(join(f.root, "count"), "utf8")).toBe("x");
		},
	);

	test("canonicalizes environment order and preserves shell quoting", async () => {
		const f = await fixture();
		const command = "printf '%s' \"$TEST_A\" >> count";
		await f.manager().startProcess(scope, command, {
			processId: "quoted",
			env: { TEST_A: "a'\n$(not-a-command)", TEST_B: "b" },
		});
		await f.manager().startProcess(scope, command, {
			processId: "quoted",
			env: { TEST_B: "b", TEST_A: "a'\n$(not-a-command)" },
		});
		expect(await readFile(join(f.root, "count"), "utf8")).toBe(
			"a'\n$(not-a-command)",
		);
	});

	test("failed command is not relaunched", async () => {
		const f = await fixture();
		const start = () =>
			f.manager().startProcess(scope, "printf x >> count; exit 7", {
				processId: "failed",
			});
		expect(await start()).toMatchObject({ status: "failed", exitCode: 7 });
		expect(await start()).toMatchObject({ status: "failed", exitCode: 7 });
		expect(await readFile(join(f.root, "count"), "utf8")).toBe("x");
	});

	test.each(["../escape", "bad/id", "", ".", "a;echo evil", "x".repeat(129)])(
		"rejects unsafe process id %s before provider calls",
		async (processId) => {
			const f = await fixture();
			const manager = f.manager();
			await expect(
				manager.startProcess(scope, "echo unsafe", { processId }),
			).rejects.toMatchObject({ code: "invalid_process_id" });
			expect(manager.ensureRunning).not.toHaveBeenCalled();
		},
	);

	test("partial preparation fails closed without overwriting or starting", async () => {
		const f = await fixture();
		await mkdir(join(f.root, "processes", "partial"), { recursive: true });
		const launch = vi.spyOn(f.runtime, "execDetached");
		await expect(
			f
				.manager()
				.startProcess(scope, "printf x >> count", { processId: "partial" }),
		).rejects.toMatchObject({ code: "process_uncertain" });
		expect(launch).not.toHaveBeenCalled();
	});

	test("launch uncertainty stays observable and retries cannot replay a claimed launch", async () => {
		const f = await fixture();
		vi.spyOn(f.runtime, "execDetached").mockImplementationOnce(async () => {
			await mkdir(
				join(f.root, ".ploy-process-claims", "uncertain", "launched"),
			);
		});
		const first = await f
			.manager()
			.startProcess(scope, "printf x >> count", { processId: "uncertain" });
		expect(first).toMatchObject({
			id: "uncertain",
			status: "unknown",
			pid: null,
			exitCode: null,
		});
		expect(
			await f
				.manager()
				.startProcess(scope, "printf x >> count", { processId: "uncertain" }),
		).toMatchObject({ status: "unknown" });
		await expect(readFile(join(f.root, "count"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	test("default starts remain independent for legacy callers", async () => {
		const f = await fixture();
		const first = await f.manager().startProcess(scope, "printf x >> count");
		const second = await f.manager().startProcess(scope, "printf x >> count");
		expect(first.id).not.toBe(second.id);
		expect(await readFile(join(f.root, "count"), "utf8")).toBe("xx");
	});
});

describe("persistent process intent", () => {
	test("refuses to replay an old process on a replacement instance", async () => {
		const f = await fixture();
		await f
			.manager()
			.startProcess(scope, "printf x >> count", { processId: "replacement" });
		await rm(join(f.root, "processes"), { recursive: true });
		f.record.containerId = "replacement-container";
		await expect(
			f
				.manager()
				.startProcess(scope, "printf x >> count", { processId: "replacement" }),
		).rejects.toMatchObject({ code: "process_uncertain" });
		expect(await readFile(join(f.root, "count"), "utf8")).toBe("x");
	});
	test("loss of transient bookkeeping never loses the persistent launch claim", async () => {
		const f = await fixture();
		await f.manager().startProcess(scope, "printf x >> count", {
			processId: "transient-loss",
		});
		await rm(join(f.root, "processes"), { recursive: true });
		expect(
			await f.manager().startProcess(scope, "printf x >> count", {
				processId: "transient-loss",
			}),
		).toMatchObject({ status: "unknown" });
		expect(await readFile(join(f.root, "count"), "utf8")).toBe("x");
	});
});

function preparationFailureTests() {
	test("lost preparation acknowledgement recovers only the same operation", async () => {
		const f = await fixture();
		const exec = f.runtime.exec;
		vi.spyOn(f.runtime, "exec").mockImplementationOnce(async (...args) => {
			await exec(...args);
			throw new Error("Preparation response lost");
		});
		await expect(
			f
				.manager()
				.startProcess(scope, "printf x >> count", { processId: "prepare-ack" }),
		).rejects.toThrow("Preparation response lost");
		expect(
			await f
				.manager()
				.startProcess(scope, "printf x >> count", { processId: "prepare-ack" }),
		).toMatchObject({ id: "prepare-ack", status: "completed" });
		expect(await readFile(join(f.root, "count"), "utf8")).toBe("x");
	});
	test("interrupted persistent claim preparation never permits launch", async () => {
		const f = await fixture();
		await mkdir(join(f.root, ".ploy-process-claims", "partial-claim"), {
			recursive: true,
		});
		const launch = vi.spyOn(f.runtime, "execDetached");
		await expect(
			f.manager().startProcess(scope, "printf x >> count", {
				processId: "partial-claim",
			}),
		).rejects.toMatchObject({ code: "process_uncertain" });
		expect(launch).not.toHaveBeenCalled();
	});
}

describe("process preparation fault boundaries", preparationFailureTests);
