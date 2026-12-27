import { describe, expect, test, vi } from "vitest";

import { SandboxManager } from "./manager.js";

import type { SandboxRecord, SandboxStore } from "./manager.js";
import type { SandboxRuntime } from "./runtime.js";

const scope = {
	organizationId: "org",
	projectId: "project",
	externalId: "recovery",
	bindingName: "Sandbox",
};
function fixture(
	existing: SandboxRecord | null = null,
	handle = "created-handle",
) {
	let row = existing;
	const faults = {
		write: 1,
		receipt: 0,
		ready: 0,
		loseDatabase: false,
		unreadable: false,
	};
	const store: SandboxStore = {
		find: async () => {
			if (faults.unreadable) {
				throw new Error("Database unavailable");
			}
			return row;
		},
		create: async (_scope, init) => {
			row = {
				...init,
				id: "record",
				externalId: scope.externalId,
				containerId: null,
				status: "provisioning",
				lastActiveAt: new Date(),
			};
			return row;
		},
		update: async (_id, patch) => {
			if (
				patch.containerId &&
				patch.status === "provisioning" &&
				faults.receipt-- > 0
			) {
				faults.unreadable = faults.loseDatabase;
				throw new Error("Receipt persistence failed");
			}
			if (patch.status === "running" && faults.ready-- > 0) {
				throw new Error("Readiness persistence failed");
			}
			row = { ...row!, ...patch };
			return row;
		},
		touch: async () => {},
	};
	const runtime: SandboxRuntime = {
		name: "fake",
		workdir: "/sandbox",
		procDir: "/processes",
		secretEnvFile: "/private.env",
		isAvailable: async () => true,
		launch: vi.fn(async () => handle),
		state: vi.fn(async () => "running" as const),
		startedAt: async () => null,
		exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		execStream: () => {
			throw new Error("Unused");
		},
		execDetached: async () => {},
		writeFile: vi.fn(async () => {
			if (faults.write-- > 0) {
				throw new Error("Private upload timed out");
			}
		}),
		stop: vi.fn(async () => {}),
		destroy: vi.fn(async () => {}),
	};
	const manager = () =>
		new SandboxManager({
			store,
			runtime,
			prepareLaunch: async () => ({
				env: {},
				secretEnv: { APP_SECRET: "private-value-never-log" },
			}),
		});
	return { faults, runtime, store, manager, row: () => row };
}

function launchRecoveryTests() {
	test("reuses a healthy running sandbox without taking the lifecycle lock", async () => {
		const f = fixture({
			id: "record",
			externalId: scope.externalId,
			containerId: "live",
			status: "running",
			image: "image",
			volumeName: "volume",
			lastActiveAt: new Date(),
		});
		let locks = 0;
		const store: SandboxStore = {
			...f.store,
			withLifecycleLock: async (_scope, run) => {
				locks += 1;
				return await run();
			},
		};
		const manager = new SandboxManager({
			store,
			runtime: f.runtime,
			prepareLaunch: async () => ({ env: {} }),
		});
		await expect(
			manager.ensureRunning(scope, undefined),
		).resolves.toMatchObject({
			containerId: "live",
		});
		expect(locks).toBe(0);
		vi.mocked(f.runtime.state).mockResolvedValue("missing");
		await expect(
			manager.ensureRunning(scope, undefined),
		).resolves.toMatchObject({
			containerId: "created-handle",
			status: "running",
		});
		expect(locks).toBe(1);
	});
	test("policy revocation cannot block destruction or trigger post-destroy probes", async () => {
		const f = fixture({
			id: "record",
			externalId: scope.externalId,
			containerId: "retained",
			status: "running",
			image: "old-image",
			volumeName: "owned-volume",
			lastActiveAt: new Date(),
			launchPolicyKey: "revoked-policy",
		});
		const policy = vi.fn(() => {
			throw new Error("Policy revoked");
		});
		const prepare = vi.fn(async () => {
			throw new Error("Must not prepare cleanup");
		});
		const manager = new SandboxManager({
			store: f.store,
			runtime: f.runtime,
			prepareLaunch: prepare,
			resolveLaunch: policy,
		});
		expect(await manager.destroy(scope)).toBe(true);
		expect(await manager.destroy(scope)).toBe(false);
		expect(await manager.info(scope)).toMatchObject({ status: "destroyed" });
		expect(await manager.peekProcess(scope, "old-process")).toBeNull();
		expect(f.runtime.destroy).toHaveBeenCalledOnce();
		expect(f.runtime.destroy).toHaveBeenCalledWith(
			"retained",
			"owned-volume",
			"record",
		);
		expect(f.runtime.launch).not.toHaveBeenCalled();
		expect(f.runtime.state).not.toHaveBeenCalled();
		expect(f.runtime.writeFile).not.toHaveBeenCalled();
		expect(policy).not.toHaveBeenCalled();
		expect(prepare).not.toHaveBeenCalled();
	});
	test("failed private environment leaves a durable provider receipt and retries the same unit", async () => {
		const f = fixture();
		await expect(
			f.manager().ensureRunning(scope, { launchPolicyKey: "policy-1" }),
		).rejects.toThrow();
		expect(f.row()).toMatchObject({
			containerId: "created-handle",
			status: "provisioning",
			launchPolicyKey: "policy-1",
		});
		expect(
			await f.manager().ensureRunning(scope, { launchPolicyKey: "policy-1" }),
		).toMatchObject({ containerId: "created-handle", status: "running" });
		expect(f.runtime.launch).toHaveBeenCalledOnce();
		expect(f.runtime.writeFile).toHaveBeenCalledTimes(2);
	});
	test("a running provider VM is not ready while persisted initialization is incomplete", async () => {
		const f = fixture({
			id: "record",
			externalId: scope.externalId,
			containerId: "retained",
			status: "provisioning",
			image: "image",
			volumeName: "retained-volume",
			lastActiveAt: new Date(),
		});
		await expect(f.manager().ensureRunning(scope, undefined)).rejects.toThrow();
		expect(f.runtime.writeFile).toHaveBeenCalledOnce();
		expect(f.runtime.launch).not.toHaveBeenCalled();
	});
	test("unrecorded confirmed-new compute is stopped without destroying a retained volume", async () => {
		const f = fixture();
		f.faults.write = 0;
		f.faults.receipt = 1;
		await expect(f.manager().ensureRunning(scope, undefined)).rejects.toThrow();
		expect(f.runtime.stop).toHaveBeenCalledWith("created-handle");
		expect(f.runtime.destroy).not.toHaveBeenCalled();
	});
	test("a failed receipt never stops a known retained handle", async () => {
		const f = fixture(
			{
				id: "record",
				externalId: scope.externalId,
				containerId: "retained",
				status: "sleeping",
				image: "image",
				volumeName: "retained-volume",
				lastActiveAt: new Date(),
			},
			"retained",
		);
		vi.mocked(f.runtime.state).mockResolvedValue("exited");
		f.faults.write = 0;
		f.faults.receipt = 1;
		await expect(f.manager().ensureRunning(scope, undefined)).rejects.toThrow();
		expect(f.runtime.stop).not.toHaveBeenCalled();
		expect(f.runtime.destroy).not.toHaveBeenCalled();
	});
	test("unknown database ownership requires reconciliation rather than unsafe cleanup", async () => {
		const f = fixture();
		f.faults.write = 0;
		f.faults.receipt = 1;
		f.faults.loseDatabase = true;
		await expect(
			f.manager().ensureRunning(scope, undefined),
		).rejects.toMatchObject({
			context: expect.objectContaining({
				containerId: "created-handle",
				projectId: "project",
				sandboxId: "record",
				phase: "receipt",
			}),
		});
		expect(f.runtime.stop).not.toHaveBeenCalled();
		expect(f.runtime.destroy).not.toHaveBeenCalled();
	});
	test("failed readiness persistence retains the handle for initialization recovery", async () => {
		const f = fixture();
		f.faults.write = 0;
		f.faults.ready = 1;
		await expect(f.manager().ensureRunning(scope, undefined)).rejects.toThrow();
		expect(f.row()).toMatchObject({
			containerId: "created-handle",
			status: "provisioning",
		});
		expect(await f.manager().ensureRunning(scope, undefined)).toMatchObject({
			status: "running",
		});
		expect(f.runtime.launch).toHaveBeenCalledOnce();
	});
}

describe("sandbox launch receipt recovery", launchRecoveryTests);
