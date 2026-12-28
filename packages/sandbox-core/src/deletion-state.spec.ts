import { expect, test, vi } from "vitest";

import { DockerRuntime } from "./docker-runtime.js";
import {
	SandboxManager,
	type SandboxRecord,
	type SandboxStore,
} from "./manager.js";

import type { SandboxRuntime } from "./runtime.js";

const scope = {
	organizationId: "org",
	projectId: "project",
	bindingName: "SANDBOX",
	externalId: "task",
};

/** A sandbox that runs at a provider with the given ways to refuse. */
function harness(
	refusal: Partial<Pick<SandboxRuntime, "destroy" | "deletionRefusedSince">>,
) {
	let row: SandboxRecord = {
		id: "record",
		externalId: "task",
		containerId: "handle",
		status: "running",
		volumeName: "volume",
		image: "image",
		lastActiveAt: new Date(0),
	};
	const store = {
		find: async () => row,
		create: async () => row,
		update: async (_id, patch) => (row = { ...row, ...patch }),
		touch: async () => {},
	} satisfies SandboxStore;
	const destroy = vi.fn(refusal.destroy ?? (async () => {}));
	const runtime: SandboxRuntime = {
		name: "fixture",
		workdir: "/sandbox",
		procDir: "/proc",
		secretEnvFile: "/secret",
		isAvailable: async () => true,
		launch: async () => "handle",
		state: async () => "running",
		startedAt: async () => null,
		exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		execStream: () => {
			throw new Error("unused");
		},
		execDetached: async () => {},
		writeFile: async () => {},
		stop: async () => {},
		...refusal,
		destroy,
	};
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const manager = new SandboxManager({
		store,
		runtime,
		logger,
		prepareLaunch: async () => ({ env: {} }),
	});
	return { destroy, logger, manager, row: () => row };
}

test("a provider that never refuses (Docker) has nothing to look up", async () => {
	expect("deletionRefusedSince" in new DockerRuntime()).toBe(false);
	const { destroy, logger, manager } = harness({});
	expect(await manager.deletionState(scope)).toEqual({ state: "none" });
	expect(await manager.requestDeletion(scope)).toEqual({
		destroyed: true,
		deletion: "accepted",
	});
	expect(destroy).toHaveBeenCalledExactlyOnceWith("handle", "volume", "record");
	expect(logger.info).toHaveBeenCalledWith("Sandbox destroyed", {
		sandboxId: "record",
	});
	expect(await manager.deletionState(scope)).toEqual({ state: "accepted" });
	expect(await manager.requestDeletion(scope)).toEqual({
		destroyed: false,
		deletion: "none",
	});
});

test("a refusal is no success for callers that only want to know whether it is destroyed", async () => {
	const { manager, row } = harness({ destroy: async () => "refused" });
	expect(await manager.destroy(scope)).toBe(false);
	expect(row()).toMatchObject({ status: "destroyed", containerId: null });
});

test("a failed look for older refusals leaves the answer open, not the deletion", async () => {
	const { logger, manager, row } = harness({
		deletionRefusedSince: async () => {
			throw new Error("database gone");
		},
	});
	expect(await manager.requestDeletion(scope)).toEqual({
		destroyed: true,
		deletion: undefined,
	});
	expect(row().status).toBe("destroyed");
	expect(logger.warn).toHaveBeenCalledOnce();
	await expect(manager.deletionState(scope)).rejects.toThrow("database gone");
});
