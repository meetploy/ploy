import { ResponseError } from "@boatdev/sdk";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";
import { createPrivateProfileExecution } from "./private-profile-runtime.js";

import type { BoatApi } from "@boatdev/sdk";
import type {
	SandboxRecord,
	SandboxRuntime,
	SandboxStore,
	StoredExecutionLease,
	RuntimeDeletionReceipt,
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
function fixture(
	rawState: "missing" | "unknown" | "destroyed" = "unknown",
	runtimeOverride?: SandboxRuntime,
) {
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
		record.protectedLease = structuredClone(value);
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
	const update = vi.fn(async (_id: string, patch: Partial<SandboxRecord>) =>
		Object.assign(record, patch),
	);
	const store = {
		find: async () => record,
		update,
		withLifecycleLock: async <T>(_scope: unknown, run: () => Promise<T>) =>
			await run(),
	} as unknown as SandboxStore;
	const destroy = vi.fn(
		async (
			handle: string,
			previous: RuntimeDeletionReceipt | undefined,
			persist: (receipt: RuntimeDeletionReceipt) => Promise<void>,
		) => {
			const receipt: RuntimeDeletionReceipt = {
				...(previous ?? {
					provider: "boat",
					handle,
					operationId: "erase-completed",
					acceptedAt: Date.now(),
				}),
				status: "completed",
				completedAt: Date.now(),
			};
			await persist(receipt);
			return receipt;
		},
	);
	const legacyDestroy = vi.fn(async () => {});
	const runtime =
		runtimeOverride ??
		({
			name: "boat",
			state: async () => "missing",
			inspectState: async () => rawState,
			destroy: legacyDestroy,
			destroyTracked: destroy,
		} as unknown as SandboxRuntime);
	const execution = createPrivateProfileExecution(
		runtime,
		() => {
			throw new Error("No launch during cleanup");
		},
		() => store,
	);
	return {
		stop: () => execution.service.stop("project", "lease", "sandbox"),
		getLease: () => structuredClone(lease),
		restart: (next: SandboxRuntime) =>
			createPrivateProfileExecution(
				next,
				() => {
					throw new Error("No launch during cleanup");
				},
				() => store,
			).service.stop("project", "lease", "sandbox"),
		record,
		update,
		destroy,
		legacyDestroy,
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
	test("completed erase plus actual readonly absence confirms cleanup before clearing the provider handle", async () => {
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
	test("accepted background deletion with lost poll and sandbox404 never frees custody", async () => {
		const deleteSandbox = vi.fn().mockResolvedValue({
			operation: {
				id: "delete-pending",
				kind: "sandbox",
				targetId: "bx_allocated",
				status: "pending",
			},
		});
		const getDeletionOperation = vi
			.fn()
			.mockRejectedValue(new Error("transport"));
		const get = vi
			.fn()
			.mockRejectedValue(
				new ResponseError(new Response(null, { status: 404 }), "not found"),
			);
		const runtime = new BoatRuntime({
			api: { deleteSandbox, getDeletionOperation, get } as unknown as BoatApi,
		});
		const f = fixture("missing", runtime);
		await expect(f.stop()).rejects.toThrow("REVOCATION_INCOMPLETE");
		expect(f.update).not.toHaveBeenCalled();
		expect(f.getLease().status).toBe("stopping");
		expect(f.getLease().stopReceipt).toBeUndefined();
		expect(f.getLease().deletionReceipt).toMatchObject({
			provider: "boat",
			handle: "bx_allocated",
			operationId: "delete-pending",
			status: "pending",
			leaseId: "lease",
			sandboxId: "sandbox",
			scopeHash: "a".repeat(64),
		});
		expect(f.record.protectedLease?.deletionReceipt?.operationId).toBe(
			"delete-pending",
		);
	});
	test("restart reconciles the persisted erase operation after sandbox404 and only releases custody on completed erase", async () => {
		const get = vi
			.fn()
			.mockRejectedValue(
				new ResponseError(new Response(null, { status: 404 }), "not found"),
			);
		const firstDelete = vi.fn().mockResolvedValue({
			operation: {
				id: "erase-durable",
				kind: "sandbox",
				targetId: "bx_allocated",
				status: "pending",
			},
		});
		const firstPoll = vi.fn().mockRejectedValue(new Error("poll lost"));
		const f = fixture(
			"missing",
			new BoatRuntime({
				api: {
					deleteSandbox: firstDelete,
					getDeletionOperation: firstPoll,
					get,
				} as unknown as BoatApi,
			}),
		);
		await expect(f.stop()).rejects.toThrow("REVOCATION_INCOMPLETE");
		const retryDelete = vi
			.fn()
			.mockRejectedValue(new Error("must not reDELETE"));
		const pendingPoll = vi.fn().mockResolvedValue({
			operation: {
				id: "erase-durable",
				kind: "sandbox",
				targetId: "bx_allocated",
				status: "blocked",
				stage: "waiting_for_uploads",
				completedAt: null,
			},
		});
		await expect(
			f.restart(
				new BoatRuntime({
					api: {
						deleteSandbox: retryDelete,
						getDeletionOperation: pendingPoll,
						get,
					} as unknown as BoatApi,
				}),
			),
		).rejects.toThrow("REVOCATION_INCOMPLETE");
		expect(retryDelete).not.toHaveBeenCalled();
		expect(pendingPoll).toHaveBeenCalledWith(
			{ operationId: "erase-durable" },
			expect.anything(),
		);
		expect(f.getLease().stopReceipt).toBeUndefined();
		expect(f.record.containerId).toBe("bx_allocated");
		const completePoll = vi.fn().mockResolvedValue({
			operation: {
				id: "erase-durable",
				kind: "sandbox",
				targetId: "bx_allocated",
				status: "completed",
				completedAt: new Date(),
			},
		});
		const receipt = await f.restart(
			new BoatRuntime({
				api: {
					deleteSandbox: retryDelete,
					getDeletionOperation: completePoll,
					get,
				} as unknown as BoatApi,
			}),
		);
		expect(receipt.profileRemoved).toBe(true);
		expect(f.getLease().deletionReceipt?.status).toBe("completed");
		expect(f.getLease().status).toBe("stopped");
		expect(f.record.containerId).toBeNull();
		expect(retryDelete).not.toHaveBeenCalled();
		expect(f.update).toHaveBeenCalledOnce();
	});
	test("a backend without tracked erase support cannot use legacy best-effort destroy for custody", async () => {
		const legacy = vi.fn(async () => {});
		const f = fixture("missing", {
			name: "boat",
			state: async () => "missing",
			inspectState: async () => "missing",
			destroy: legacy,
		} as unknown as SandboxRuntime);
		await expect(f.stop()).rejects.toThrow("REVOCATION_INCOMPLETE");
		expect(legacy).not.toHaveBeenCalled();
		expect(f.update).not.toHaveBeenCalled();
	});
}
describe("protected provider cleanup confirmation", recoveryTests);
