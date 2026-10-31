import { beforeEach, describe, expect, test, vi } from "vitest";

import { createPrivateProfileExecution } from "./private-profile-runtime.js";

import type {
	SandboxRecord,
	SandboxRuntime,
	SandboxStore,
	StoredExecutionLease,
} from "@meetploy/sandbox-core";

const mocks = vi.hoisted(() => ({ lease: vi.fn(), save: vi.fn() }));
vi.mock("./private-profile-store.js", () => ({
	privateProfileStore: {
		withConnectionLock: async <T>(_scope: unknown, run: () => Promise<T>) =>
			await run(),
		lease: mocks.lease,
		saveLease: mocks.save,
	},
}));
function fixture(rawState: "missing" | "unknown" | "destroyed" = "unknown") {
	let lease: StoredExecutionLease = {
		leaseId: "lease",
		profileId: "profile",
		projectId: "project",
		organizationId: "org",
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
		status: "ready",
		scopeHash: "a".repeat(64),
	};
	mocks.lease.mockImplementation(async () => structuredClone(lease));
	mocks.save.mockImplementation(async (value: StoredExecutionLease) => {
		lease = structuredClone(value);
	});
	const record: SandboxRecord = {
		id: "record",
		externalId: "sandbox",
		projectId: "project",
		organizationId: "org",
		containerId: "bx_allocated",
		image: "fixture",
		volumeName: "volume",
		status: "running",
		protectedLease: lease,
		lastActiveAt: new Date(),
	};
	const update = vi.fn(async () => record);
	const store = {
		find: async () => record,
		update,
		withLifecycleLock: async <T>(_scope: unknown, run: () => Promise<T>) =>
			await run(),
	} as unknown as SandboxStore;
	const destroy = vi.fn(async () => {});
	const runtime = {
		name: "boat",
		state: async () => "missing",
		inspectState: async () => rawState,
		destroy,
	} as unknown as SandboxRuntime;
	const execution = createPrivateProfileExecution(
		runtime,
		() => {
			throw new Error("No launch during cleanup");
		},
		() => store,
	);
	return {
		stop: () => execution.service.stop("project", "lease", "sandbox"),
		record,
		update,
		destroy,
	};
}
beforeEach(() => vi.clearAllMocks());
function recoveryTests() {
	test.each(["unknown", "destroyed"] as const)(
		"normalized missing is not deletion confirmation when raw provider state is %s",
		async (raw) => {
			const f = fixture(raw);
			await expect(f.stop()).rejects.toThrow("REVOCATION_INCOMPLETE");
			expect(f.update).not.toHaveBeenCalled();
			expect(mocks.save).toHaveBeenCalledWith(
				expect.objectContaining({
					revokedAt: expect.any(Number),
					status: "stopping",
				}),
			);
		},
	);
	test("actual readonly absence confirms cleanup before clearing the provider handle", async () => {
		const f = fixture("missing");
		expect(await f.stop()).toMatchObject({
			stopped: true,
			profileRemoved: true,
			descendantsStopped: true,
			fenceInstalled: true,
		});
		expect(f.update).toHaveBeenCalledWith("record", {
			status: "destroyed",
			containerId: null,
		});
	});
	test("uncertain pending creation cannot claim not-installed or release the connection slot", async () => {
		const f = fixture("missing");
		f.record.containerId = null;
		f.record.creationAttempt = {
			version: 1,
			key: "creation",
			requestHash: "b".repeat(64),
			createdAt: Date.now(),
			provider: "boat",
			binding: { snapshotId: "snapshot", profile: "isolated" },
			policyKey: "native-policy",
			allocatedHandle: null,
		};
		await expect(f.stop()).rejects.toThrow("REVOCATION_INCOMPLETE");
		expect(f.destroy).not.toHaveBeenCalled();
	});
}
describe("protected provider cleanup confirmation", recoveryTests);
