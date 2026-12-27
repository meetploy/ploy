import { describe, expect, test, vi } from "vitest";

import { DockerRuntime } from "./docker-runtime.js";
import { SandboxManager } from "./manager.js";

import type {
	SandboxManagerOptions,
	SandboxRecord,
	SandboxStore,
} from "./manager.js";
import type {
	RuntimeExecStream,
	SandboxRuntime,
	SandboxRuntimeState,
} from "./runtime.js";

const scope = {
	organizationId: "org",
	projectId: "project",
	externalId: "task",
	bindingName: "Sandbox",
};
const launch = { ttlSeconds: 120, machineType: "large" };

/**
 * A sandbox that went idle (its record holds a stopped handle), or with
 * `awake` one that is already running.
 */
function sleeping(
	enforcesLaunchTtl = true,
	awake = false,
	allowsMachineTypes: SandboxManagerOptions["allowsMachineTypes"] = async () =>
		true,
) {
	let row: SandboxRecord = {
		id: "record",
		externalId: scope.externalId,
		containerId: awake ? "live" : "slept",
		status: awake ? "running" : "sleeping",
		image: "image",
		volumeName: "volume",
		lastActiveAt: new Date(),
	};
	let state: SandboxRuntimeState = awake ? "running" : "exited";
	const store: SandboxStore = {
		find: async () => row,
		create: async () => row,
		update: vi.fn(async (_id: string, patch: Partial<SandboxRecord>) => {
			row = { ...row, ...patch };
			return row;
		}),
		touch: async () => {},
	};
	const stream: RuntimeExecStream = {
		onStdout: () => {},
		onStderr: () => {},
		onError: () => {},
		onClose: (cb) => queueMicrotask(cb),
		kill: () => {},
	};
	const runtime: SandboxRuntime = {
		name: "fake",
		enforcesLaunchTtl,
		appliesLaunchMachineType: enforcesLaunchTtl,
		workdir: "/sandbox",
		procDir: "/processes",
		secretEnvFile: "/private.env",
		isAvailable: async () => true,
		launch: vi.fn(async () => {
			state = "running";
			return "woken";
		}),
		state: vi.fn(async () => state),
		startedAt: async () => null,
		exec: async () => ({ stdout: "1\n", stderr: "", exitCode: 0 }),
		execStream: () => stream,
		execDetached: async () => {},
		writeFile: async () => {},
		stop: async () => {},
		destroy: async () => {},
	};
	const manager = new SandboxManager({
		store,
		runtime,
		prepareLaunch: async () => ({ env: {} }),
		allowsMachineTypes,
	});
	return { manager, runtime, store };
}

/**
 * Every manager entry point a worker route reaches that can launch or resume
 * the sandbox, called with the worker's launch options.
 */
const WAKES: [string, (m: SandboxManager) => Promise<unknown>][] = [
	["launch", (m) => m.launch(scope, launch)],
	["createSession", (m) => m.createSession(scope, undefined, launch)],
	["exec", (m) => m.exec(scope, "true", undefined, launch)],
	[
		"execStream",
		async (m) =>
			await (await m.execStream(scope, "true", undefined, launch)).cancel(),
	],
	["writeFile", (m) => m.writeFile(scope, "/a", "x", launch)],
	["readFile", (m) => m.readFile(scope, "/a", undefined, launch)],
	["deleteFile", (m) => m.deleteFile(scope, "/a", undefined, launch)],
	["mkdir", (m) => m.mkdir(scope, "/d", undefined, undefined, launch)],
	["listFiles", (m) => m.listFiles(scope, "/", undefined, launch)],
	[
		"gitCheckout",
		(m) =>
			m.gitCheckout(scope, "https://example.test/r.git", undefined, launch),
	],
	["setEnvVars", (m) => m.setEnvVars(scope, { A: "1" }, undefined, launch)],
	[
		"startProcess",
		(m) => m.startProcess(scope, "agent", { processId: "p" }, launch),
	],
	["listProcesses", (m) => m.listProcesses(scope, launch)],
	["getProcess", (m) => m.getProcess(scope, "p", launch)],
	["getProcessLogs", (m) => m.getProcessLogs(scope, "p", launch)],
	[
		"streamProcessLogs",
		async (m) => await (await m.streamProcessLogs(scope, "p", launch)).cancel(),
	],
	["killProcess", (m) => m.killProcess(scope, "p", launch)],
];

describe("launch TTL on every manager path that wakes a sandbox", () => {
	test.each(WAKES)(
		"%s resumes a sleeping sandbox with the caller's ttlSeconds and size",
		async (_name, call) => {
			const { manager, runtime } = sleeping();
			await call(manager).catch(() => undefined);
			expect(runtime.launch).toHaveBeenCalledTimes(1);
			expect(vi.mocked(runtime.launch).mock.calls[0][0]).toMatchObject({
				previousHandle: "slept",
				ttlSeconds: 120,
				machineType: "large",
				requireMachineType: true,
			});
		},
	);

	test.each(WAKES)(
		"%s starts nothing on a size the organization may not use",
		async (_name, call) => {
			const allowed = vi.fn(async () => false);
			const { manager, runtime, store } = sleeping(true, false, allowed);
			await expect(call(manager)).rejects.toMatchObject({
				code: "machine_type_not_allowed",
			});
			expect(allowed).toHaveBeenCalledWith(scope);
			expect(runtime.launch).not.toHaveBeenCalled();
			expect(store.update).not.toHaveBeenCalled();
		},
	);

	test("without a list nobody may use a size above small", async () => {
		const { runtime, store } = sleeping();
		const manager = new SandboxManager({
			store,
			runtime,
			prepareLaunch: async () => ({ env: {} }),
		});
		expect(await manager.allowsMachineTypes(scope)).toBe(false);
		await expect(
			manager.launch(scope, { machineType: "default" }),
		).rejects.toMatchObject({ code: "machine_type_not_allowed" });
		await manager.launch(scope, { machineType: "small" });
		expect(runtime.launch).toHaveBeenCalledOnce();
	});

	test("a build needs no permission for its size, and may fall back to the one it had", async () => {
		const { manager, runtime } = sleeping(true, false, async () => false);
		await manager.launch(
			{ ...scope, externalId: "ploy-build:branch" },
			{ machineType: "xlarge" },
		);
		expect(vi.mocked(runtime.launch).mock.calls[0][0]).toMatchObject({
			machineType: "xlarge",
			requireMachineType: false,
		});
	});

	test("a machine that runs by the time a call gets its turn is used without permission", async () => {
		const { manager, runtime } = sleeping(true, true, async () => false);
		// Another call started it after this one had looked.
		vi.mocked(runtime.state).mockResolvedValueOnce("exited");
		await expect(manager.ensureRunning(scope, launch)).resolves.toMatchObject({
			containerId: "live",
		});
		expect(runtime.launch).not.toHaveBeenCalled();
	});

	test("the list being unreadable starts nothing", async () => {
		const { manager, runtime, store } = sleeping(true, false, async () => {
			throw new Error("database away");
		});
		await expect(manager.launch(scope, launch)).rejects.toThrow(
			"database away",
		);
		expect(runtime.launch).not.toHaveBeenCalled();
		expect(store.update).not.toHaveBeenCalled();
	});

	test.each(WAKES)(
		"%s on an already-running sandbox does not relaunch, resize or extend it",
		async (_name, call) => {
			// Not even for an organization that may not use the size any more.
			const { manager, runtime, store } = sleeping(
				true,
				true,
				async () => false,
			);
			await call(manager).catch(() => undefined);
			expect(runtime.launch).not.toHaveBeenCalled();
			expect(store.update).not.toHaveBeenCalled();
		},
	);

	test("inspection, info, stop and destroy never wake it", async () => {
		const { manager, runtime } = sleeping();
		await manager.inspect(scope);
		await manager.info(scope);
		await manager.peekProcess(scope, "p");
		await manager.stop(scope);
		await manager.destroy(scope);
		expect(runtime.launch).not.toHaveBeenCalled();
	});

	test("the manager advertises launchTtlSeconds only for a runtime that enforces it", () => {
		expect(sleeping(true).manager.launchTtlSeconds).toBe(true);
		expect(sleeping(false).manager.launchTtlSeconds).toBe(false);
		const docker = new SandboxManager({
			store: {} as SandboxStore,
			runtime: new DockerRuntime(),
			prepareLaunch: async () => ({ env: {} }),
		});
		expect(
			(new DockerRuntime() as SandboxRuntime).enforcesLaunchTtl,
		).toBeUndefined();
		expect(docker.launchTtlSeconds).toBe(false);
	});

	test("the manager offers machine sizes only for a runtime that applies them", () => {
		expect(sleeping(true).manager.launchMachineType).toBe(true);
		expect(sleeping(false).manager.launchMachineType).toBe(false);
		expect(
			(new DockerRuntime() as SandboxRuntime).appliesLaunchMachineType,
		).toBeUndefined();
	});
});
