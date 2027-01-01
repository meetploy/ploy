import { expect, test, vi } from "vitest";

import { SandboxManager } from "./manager.js";

import type { SandboxStore } from "./manager.js";
import type { SandboxRuntime } from "./runtime.js";

const scope = {
	organizationId: "org",
	projectId: "project",
	externalId: "task",
	bindingName: "SANDBOX",
};

/** A manager whose provider supports no guard of its own, like Docker. */
function setup(status = "stopped") {
	const calls = { launch: vi.fn(), destroy: vi.fn(), update: vi.fn() };
	const record = {
		id: "record",
		externalId: "task",
		status,
		containerId: "container",
		volumeName: "volume",
	};
	const manager = new SandboxManager({
		store: {
			find: async () => record,
			update: calls.update,
			touch: async () => {},
		} as unknown as SandboxStore,
		runtime: {
			name: "plain",
			state: async () => status,
			launch: calls.launch,
			destroy: calls.destroy,
		} as unknown as SandboxRuntime,
		prepareLaunch: async () => ({ env: {} }),
	});
	return { manager, calls };
}

test("a provider that cannot honor a guard refuses it and does nothing", async () => {
	const { manager, calls } = setup();
	expect(manager.guards).toEqual(["require-running"]);
	for (const refused of [
		manager.launch(scope, { resumeOnly: true }),
		manager.requestDeletion(scope, undefined, { confirmErasure: true }),
	]) {
		await expect(refused).rejects.toMatchObject({ code: "guard_unsupported" });
	}
	for (const call of Object.values(calls)) {
		expect(call).not.toHaveBeenCalled();
	}
});

test("without a guard the runtime gets the same call as before", async () => {
	const { manager, calls } = setup();
	calls.update.mockResolvedValue({});
	expect(await manager.requestDeletion(scope)).toEqual({
		destroyed: true,
		deletion: "accepted",
	});
	expect(calls.destroy.mock.calls).toEqual([["container", "volume", "record"]]);
});

test("require-running works on any provider", async () => {
	await expect(
		setup().manager.launch(scope, { requireRunning: true }),
	).rejects.toMatchObject({ code: "not_running" });
	expect(
		await setup("running").manager.launch(scope, { requireRunning: true }),
	).toMatchObject({ status: "running" });
});
