import { describe, expect, test, vi } from "vitest";

import {
	SandboxManager,
	type SandboxRecord,
	type SandboxStore,
} from "./manager.js";
import { PrivateProfileError } from "./private-profile.js";

import type { StoredExecutionLease } from "./private-profile-service.js";
import type { SandboxRuntime } from "./runtime.js";

const scope = {
	projectId: "project",
	organizationId: "org",
	externalId: "sandbox",
	bindingName: "",
};
function fixture() {
	const lease: StoredExecutionLease = {
		organizationId: "org",
		projectId: "project",
		leaseId: "lease",
		profileId: "profile",
		ownerId: "owner",
		connectionId: "connection",
		family: "codex",
		provider: "openai",
		version: 1,
		generation: 1,
		leaseEpoch: 1,
		taskId: "task",
		attemptId: "attempt",
		epoch: 1,
		sandboxId: "sandbox",
		expiresAt: Date.now() + 60000,
		requestedExpiresAt: Date.now() + 60000,
		revokedAt: null,
		scopeHash: "a".repeat(64),
		status: "ready",
	};
	let record: SandboxRecord = {
		id: "record",
		...scope,
		image: "fixture",
		volumeName: "volume",
		status: "provisioning",
		containerId: null,
		launchPolicyKey: "native-policy",
		protectedLease: lease,
		lastActiveAt: new Date(),
		sleepAfterS: 600,
		keepAlive: false,
	};
	const store: SandboxStore = {
		find: async () => structuredClone(record),
		create: async () => {
			throw new Error("Already reserved");
		},
		update: async (_id, patch) => {
			record = { ...record, ...patch };
			return structuredClone(record);
		},
		touch: async () => {},
		listIdle: async () => [],
	};
	const exec = vi.fn(async (_handle: string, _command: string) => ({
		stdout: "",
		stderr: "",
		exitCode: 0,
	}));
	const runtime: SandboxRuntime = {
		name: "fixture",
		workdir: "/workspace",
		procDir: "/private/processes",
		secretEnvFile: "/private/environment",
		isAvailable: async () => true,
		launch: vi.fn(async () => "handle"),
		state: async () => "running",
		startedAt: async () => null,
		exec,
		execStream: () => {
			throw new Error("not used");
		},
		execDetached: async () => {},
		writeFile: vi.fn(async () => {}),
		stop: vi.fn(async () => {}),
		destroy: vi.fn(async () => {}),
	};
	const initialize = vi.fn(async () => {
		expect((await store.find(scope))?.containerId).toBe("handle");
		expect((await store.find(scope))?.status).toBe("provisioning");
	});
	const actor = vi.fn(async (_record: SandboxRecord, command: string) => ({
		command: "sealed-actor " + command,
		options: { cwd: "/workspace", env: {} },
	}));
	const resolve = vi.fn(async () => {
		if (lease.revokedAt !== null || Date.now() >= lease.expiresAt) {
			throw new PrivateProfileError("LEASE_REVOKED");
		}
		return { launchPolicyKey: "native-policy", ttlSeconds: 60 };
	});
	const manager = new SandboxManager({
		store,
		runtime,
		prepareLaunch: async () => ({ env: {} }),
		resolveLaunch: resolve,
		protectedOperations: {
			initialize,
			prepareActor: actor,
			cleanup: async (_scope, record, action) => {
				if (action === "stop") {
					await runtime.stop(record.containerId!);
				} else {
					await runtime.destroy(
						record.containerId,
						record.volumeName,
						record.id,
					);
				}
			},
		},
	});
	return { manager, store, runtime, exec, initialize, actor, resolve, lease };
}
function protectedManagerTests() {
	test("provider handle commits before protected installation and before actor execution", async () => {
		const f = fixture();
		await f.manager.exec(scope, "user-command");
		expect(f.initialize).toHaveBeenCalledOnce();
		expect(f.actor).toHaveBeenCalledOnce();
		expect(f.exec.mock.calls.at(-1)?.[1]).toBe("sealed-actor user-command");
		expect((await f.store.find(scope))?.status).toBe("running");
	});
	test("partial protected installation retains provisioning handle and never executes user code", async () => {
		const f = fixture();
		f.initialize.mockRejectedValueOnce(new Error("fixture-install-failure"));
		await expect(f.manager.exec(scope, "user-command")).rejects.toThrow();
		expect(await f.store.find(scope)).toMatchObject({
			containerId: "handle",
			status: "provisioning",
		});
		expect(f.actor).not.toHaveBeenCalled();
		expect(f.runtime.launch).toHaveBeenCalledOnce();
	});
	test("every already-running exec revalidates revocation before any provider command", async () => {
		const f = fixture();
		await f.manager.exec(scope, "first");
		f.lease.revokedAt = Date.now();
		const count = f.exec.mock.calls.length;
		await expect(f.manager.exec(scope, "second")).rejects.toThrow(
			"LEASE_REVOKED",
		);
		expect(f.exec.mock.calls).toHaveLength(count);
	});
	test("absolute deadline is passed as trusted runtime metadata, not public env", async () => {
		const f = fixture();
		await f.manager.ensureRunning(scope, undefined);
		expect(f.runtime.launch).toHaveBeenCalledWith(
			expect.objectContaining({
				absoluteExpiresAt: f.lease.expiresAt,
				env: {},
			}),
		);
	});
	test("root file/Git/env fallthrough and random process launches are explicitly denied", async () => {
		const f = fixture();
		for (const action of [
			() =>
				f.manager.writeFile(
					scope,
					"/run/ploy/private-profiles/profile/auth.json",
					"bad",
				),
			() =>
				f.manager.readFile(
					scope,
					"/run/ploy/private-profiles/profile/auth.json",
				),
			() =>
				f.manager.deleteFile(
					scope,
					"/run/ploy/private-profiles/profile/auth.json",
				),
			() => f.manager.mkdir(scope, "/tmp/unsafe"),
			() => f.manager.listFiles(scope, "/run/ploy"),
			() => f.manager.setEnvVars(scope, { LD_PRELOAD: "unsafe" }),
			() => f.manager.startProcess(scope, "user-command"),
		]) {
			await expect(action()).rejects.toThrow();
		}
		expect(f.actor).not.toHaveBeenCalled();
	});
	test("cleanup remains possible after expiry/revocation", async () => {
		const f = fixture();
		await f.manager.ensureRunning(scope, undefined);
		f.lease.revokedAt = Date.now();
		await f.manager.stop(scope);
		expect(f.runtime.stop).toHaveBeenCalledWith("handle");
		await f.manager.destroy(scope);
		expect(f.runtime.destroy).toHaveBeenCalled();
	});
	test("protected read-only process status never provisions or resumes an instance", async () => {
		const f = fixture();
		expect(await f.manager.listProcesses(scope)).toEqual([]);
		expect(await f.manager.getProcess(scope, "stable")).toBeNull();
		expect(f.runtime.launch).not.toHaveBeenCalled();
		expect(f.resolve).not.toHaveBeenCalled();
		expect(f.initialize).not.toHaveBeenCalled();
	});
	test("retention cannot turn a stale idle candidate into revocation of a live protected lease", async () => {
		const f = fixture();
		await f.manager.ensureRunning(scope, undefined);
		expect(await f.manager.destroy(scope, new Date(Date.now() + 1000))).toBe(
			false,
		);
		expect(f.runtime.destroy).not.toHaveBeenCalled();
	});
}
describe("protected sandbox manager boundary", protectedManagerTests);
