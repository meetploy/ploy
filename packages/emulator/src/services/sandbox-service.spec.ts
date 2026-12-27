import { beforeEach, describe, expect, test, vi } from "vitest";

import { createEmulatorSandboxManager } from "./sandbox-service.js";

import type * as SandboxCore from "@meetploy/sandbox-core";

const docker = vi.hoisted(() => ({
	state: "stopped" as "running" | "stopped",
	stop: vi.fn(),
	destroy: vi.fn(),
}));

/** The emulator's own store and the real manager, with a stand-in for Docker. */
vi.mock("@meetploy/sandbox-core", async (original) => {
	const core = await original<typeof SandboxCore>();
	class Manager extends core.SandboxManager {
		public constructor(options: SandboxCore.SandboxManagerOptions) {
			super({
				...options,
				runtime: {
					name: "docker",
					workdir: "/sandbox",
					procDir: "/proc",
					secretEnvFile: "/secret",
					isAvailable: async () => true,
					launch: async () => {
						docker.state = "running";
						return "container";
					},
					state: async () =>
						docker.state === "running" ? "running" : "exited",
					inspectState: async () => docker.state,
					startedAt: async () => new Date(),
					exec: async () => ({ stdout: "ran", stderr: "", exitCode: 0 }),
					execStream: () => {
						throw new Error("unused");
					},
					execDetached: async () => {},
					writeFile: async () => {},
					stop: async () => {
						docker.stop();
						docker.state = "stopped";
					},
					destroy: async () => {
						docker.destroy();
					},
				},
			});
		}
	}
	return { ...core, SandboxManager: Manager };
});

const scope = {
	organizationId: "org",
	projectId: "project",
	bindingName: "SANDBOX",
	externalId: "task",
};
beforeEach(() => {
	vi.clearAllMocks();
	docker.state = "stopped";
	process.env.SANDBOX_LOG_EXEC = "0";
});

describe("stop({ run }) under ploy dev", () => {
	test("stops, answers a second call, and the next command resumes it", async () => {
		const manager = createEmulatorSandboxManager();
		await manager.exec(scope, "true");
		const { run } = await manager.inspect(scope, { run: true });
		expect(await manager.stopRun(scope, run!)).toEqual({ outcome: "accepted" });
		expect(await manager.stopRun(scope, run!)).toEqual({
			outcome: "already_stopped",
		});
		expect((await manager.inspect(scope)).knownStopped).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect((await manager.exec(scope, "true")).stdout).toBe("ran");
		expect(await manager.stopRun(scope, run!)).toEqual({ outcome: "refused" });
		expect(docker.stop).toHaveBeenCalledOnce();
		expect(docker.destroy).not.toHaveBeenCalled();
	});

	test("a sandbox that nobody made is not found", async () => {
		expect(await createEmulatorSandboxManager().stopRun(scope, "run")).toEqual({
			outcome: "not_found",
		});
	});
});
