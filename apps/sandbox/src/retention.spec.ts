import { beforeEach, describe, expect, test, vi } from "vitest";

const {
	findSandboxes,
	findProjects,
	destroy,
	listPloySandboxes,
	boatDestroy,
	findLock,
	acquireLock,
	releaseLock,
	stop,
	hasRunningProcesses,
	inspectState,
	retireMissing,
} = vi.hoisted(() => ({
	inspectState: vi.fn(),
	retireMissing: vi.fn(),
	hasRunningProcesses: vi.fn(),
	findSandboxes: vi.fn(),
	findLock: vi.fn(),
	acquireLock: vi.fn(),
	releaseLock: vi.fn(),
	stop: vi.fn(),
	findProjects: vi.fn(),
	destroy: vi.fn(),
	listPloySandboxes: vi.fn(),
	boatDestroy: vi.fn(),
}));

vi.mock("@meetploy/db", () => ({
	acquireLock,
	releaseLock,
	db: {
		query: {
			sandbox: { findMany: findSandboxes },
			lock: { findFirst: findLock },
			project: { findMany: findProjects },
		},
	},
	ProjectStatus: { DELETED: "deleted" },
	SandboxStatus: {
		RUNNING: "running",
		PROVISIONING: "provisioning",
		SLEEPING: "sleeping",
		STOPPED: "stopped",
		DESTROYED: "destroyed",
	},
}));

vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("./deletion-refusals.js", () => ({
	refusedHandles: async () => new Set(),
}));

vi.mock("./boat-runtime.js", () => {
	class BoatRuntime {
		listPloySandboxes = listPloySandboxes;
		destroy = boatDestroy;
		inspectState = inspectState;
	}
	return { BoatRuntime };
});

vi.mock("./manager.js", async () => {
	const { BoatRuntime } = await import("./boat-runtime.js");
	return {
		manager: { destroy, stop, hasRunningProcesses, retireMissing },
		runtime: new BoatRuntime(),
	};
});

const {
	sweepRetention,
	sweepDeletedProjects,
	sweepAbandonedBuilds,
	reconcileProviderState,
} = await import("./retention.js");

const row = (id: string, projectId = "p1") => ({
	id,
	organizationId: "o1",
	projectId,
	externalId: `ext-${id}`,
	status: "sleeping",
});

describe("sweepRetention", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		destroy.mockResolvedValue(true);
		findProjects.mockResolvedValue([]);
		listPloySandboxes.mockResolvedValue([]);
	});

	test("destroys suspended sandboxes past the retention window", async () => {
		findSandboxes.mockResolvedValueOnce([row("old")]);
		await sweepRetention(30);

		const where = findSandboxes.mock.calls[0][0].where;
		expect(where.status).toEqual({ in: ["sleeping", "stopped"] });
		const cutoff = where.lastActiveAt.lt as Date;
		expect(Date.now() - cutoff.getTime()).toBeCloseTo(30 * 86_400_000, -4);
		expect(destroy).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "p1", externalId: "ext-old" }),
			cutoff,
		);
	});

	test("does not count candidates that resumed before deletion", async () => {
		findSandboxes.mockResolvedValueOnce([row("resumed")]);
		destroy.mockResolvedValueOnce(false);
		await expect(sweepRetention(30)).resolves.toBe(0);
	});

	test("skips the window when retention is disabled", async () => {
		await sweepRetention(0);
		expect(findSandboxes).not.toHaveBeenCalled();
	});

	test("deletes only old Boat sandboxes whose record is gone or moved on", async () => {
		const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
		listPloySandboxes.mockResolvedValue([
			{ sandboxId: "bx_tracked", recordId: "r1", createdAt: old },
			{ sandboxId: "bx_untracked", recordId: "r2", createdAt: old },
			{ sandboxId: "bx_replaced", recordId: "r3", createdAt: old },
			{ sandboxId: "bx_fresh", recordId: "r4", createdAt: new Date() },
		]);
		findSandboxes.mockResolvedValueOnce([
			{ id: "r1", status: "running", containerId: "bx_tracked" },
			{ id: "r3", status: "running", containerId: "bx_newer" },
		]);
		await sweepRetention(0);

		expect(boatDestroy.mock.calls.map(([id]) => id as string).sort()).toEqual([
			"bx_replaced",
			"bx_untracked",
		]);
	});
});

describe("sweepDeletedProjects", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		destroy.mockResolvedValue(true);
	});

	test("destroys every live sandbox of a deleted project", async () => {
		findProjects.mockResolvedValue([{ id: "gone" }]);
		findSandboxes.mockResolvedValueOnce([row("a", "gone"), row("b", "gone")]);
		await expect(sweepDeletedProjects()).resolves.toBe(2);

		expect(findProjects.mock.calls[0][0].where).toEqual({
			status: { eq: "deleted" },
		});
		expect(findSandboxes.mock.calls[0][0].where).toEqual({
			projectId: { in: ["gone"] },
			status: { ne: "destroyed" },
		});
	});

	test("goes on after a sandbox that could not be destroyed", async () => {
		findProjects.mockResolvedValue([{ id: "gone" }]);
		findSandboxes.mockResolvedValueOnce([row("a", "gone"), row("b", "gone")]);
		destroy.mockRejectedValueOnce(new Error("provider is away"));
		await expect(sweepDeletedProjects()).resolves.toBe(1);
		expect(destroy).toHaveBeenCalledTimes(2);
	});

	test("reads no sandboxes while no project is deleted", async () => {
		findProjects.mockResolvedValue([]);
		await expect(sweepDeletedProjects()).resolves.toBe(0);
		expect(findSandboxes).not.toHaveBeenCalled();
	});
});

describe("abandoned build reconciliation", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		findSandboxes.mockResolvedValue([
			{ ...row("build"), externalId: "ploy-build:p1:hash" },
		]);
		findLock.mockResolvedValue(undefined);
		acquireLock.mockResolvedValue("reconciler-owner");
		destroy.mockResolvedValue(true);
		hasRunningProcesses.mockResolvedValue(true);
	});
	test("does not touch a branch owned by a live builder", async () => {
		findLock.mockResolvedValue({ updatedAt: new Date() });
		await sweepAbandonedBuilds();
		expect(acquireLock).not.toHaveBeenCalled();
		expect(stop).not.toHaveBeenCalled();
	});
	test("does not stop a branch when another builder wins the lock", async () => {
		acquireLock.mockResolvedValue(null);
		await sweepAbandonedBuilds();
		expect(stop).not.toHaveBeenCalled();
		expect(destroy).not.toHaveBeenCalled();
	});
	test("archives abandoned builds while holding branch ownership", async () => {
		await sweepAbandonedBuilds();
		expect(stop).toHaveBeenCalledWith(
			expect.objectContaining({
				externalId: "ploy-build:p1:hash",
				bindingName: "__ploy_build",
			}),
		);
		expect(releaseLock).toHaveBeenCalledWith(
			"deployment:branch:p1:hash",
			"reconciler-owner",
		);
		expect(destroy).not.toHaveBeenCalled();
	});
	test("destroys when archival fails and releases only its own lease", async () => {
		stop.mockRejectedValue(new Error("archive failed"));
		expect(await sweepAbandonedBuilds()).toBe(1);
		expect(destroy).toHaveBeenCalledTimes(1);
		expect(releaseLock).toHaveBeenCalledWith(
			"deployment:branch:p1:hash",
			"reconciler-owner",
		);
	});
	test("destroys a build whose creation was never answered, once it can't be repeated", async () => {
		const open = (ageMs: number) => ({
			...row("build"),
			externalId: "ploy-build:p1:hash",
			creationAttempt: {
				allocatedHandle: null,
				createdAt: Date.now() - ageMs,
				named: true,
			},
		});
		findSandboxes.mockResolvedValue([open(9 * 60_000)]);
		expect(await sweepAbandonedBuilds()).toBe(0);
		expect(destroy).not.toHaveBeenCalled();
		findSandboxes.mockResolvedValue([open(11 * 60_000)]);
		expect(await sweepAbandonedBuilds()).toBe(1);
		expect(releaseLock).toHaveBeenCalledTimes(2);
	});
	test("leaves a finished build's kept-warm sandbox to the idle sweeper", async () => {
		findSandboxes.mockResolvedValue([
			{ ...row("build"), externalId: "ploy-build:p1:hash", keepAlive: false },
		]);
		hasRunningProcesses.mockResolvedValue(false);
		await sweepAbandonedBuilds();
		expect(hasRunningProcesses).toHaveBeenCalledWith(
			expect.objectContaining({ externalId: "ploy-build:p1:hash" }),
		);
		expect(stop).not.toHaveBeenCalled();
		expect(destroy).not.toHaveBeenCalled();
		expect(releaseLock).toHaveBeenCalledWith(
			"deployment:branch:p1:hash",
			"reconciler-owner",
		);
	});
	test("stops a kept-warm sandbox whose build is still running unowned", async () => {
		findSandboxes.mockResolvedValue([
			{ ...row("build"), externalId: "ploy-build:p1:hash", keepAlive: false },
		]);
		await sweepAbandonedBuilds();
		expect(stop).toHaveBeenCalledTimes(1);
	});
});

describe("provider state reconciliation", () => {
	const candidate = (id: string, extra: Record<string, unknown> = {}) => ({
		id,
		organizationId: "o1",
		projectId: "p1",
		externalId: `ext-${id}`,
		containerId: `bx_${id}`,
		creationAttempt: null,
		...extra,
	});

	beforeEach(() => {
		vi.resetAllMocks();
		inspectState.mockResolvedValue("running");
		retireMissing.mockImplementation(
			async (
				_scope: unknown,
				handle: string,
				_settledBefore: Date,
				inspect: (handle: string) => Promise<string>,
			) => {
				const state = await inspect(handle);
				return state === "missing" || state === "destroyed" ? state : null;
			},
		);
	});

	test("retires only records whose provider machine is missing or cancelled", async () => {
		const states: Record<string, string> = {
			bx_gone: "missing",
			bx_cancelled: "destroyed",
			bx_running: "running",
			bx_archived: "stopped",
			bx_booting: "transitioning",
			bx_flaky: "unknown",
		};
		inspectState.mockImplementation((handle: string) =>
			Promise.resolve(states[handle]),
		);
		findSandboxes.mockResolvedValueOnce(
			Object.keys(states).map((handle) => candidate(handle.slice(3))),
		);

		await expect(reconcileProviderState()).resolves.toBe(2);

		expect(retireMissing.mock.calls.map(([, handle]) => handle)).toEqual([
			"bx_gone",
			"bx_cancelled",
		]);
		expect(retireMissing).toHaveBeenCalledWith(
			expect.objectContaining({ projectId: "p1", externalId: "ext-gone" }),
			"bx_gone",
			expect.any(Date),
			expect.any(Function),
		);
		expect(boatDestroy).not.toHaveBeenCalled();
		expect(destroy).not.toHaveBeenCalled();
	});

	test("selects settled, unprotected candidates in bounded pages", async () => {
		findSandboxes
			.mockResolvedValueOnce([candidate("a"), candidate("b")])
			.mockResolvedValueOnce([candidate("c")])
			.mockResolvedValueOnce([]);

		await reconcileProviderState(2);
		const first = findSandboxes.mock.calls[0][0];
		expect(first).toMatchObject({
			where: {
				id: { gt: "" },
				status: { ne: "destroyed" },
				containerId: { isNotNull: true },
				protectedLease: { isNull: true },
			},
			orderBy: { id: "asc" },
			limit: 2,
		});
		const settledBefore = first.where.lastActiveAt.lt as Date;
		expect(Date.now() - settledBefore.getTime()).toBeGreaterThanOrEqual(
			30 * 60_000,
		);

		await reconcileProviderState(2);
		expect(findSandboxes.mock.calls[1][0].where.id).toEqual({ gt: "b" });
		await reconcileProviderState(2);
		expect(findSandboxes.mock.calls[2][0].where.id).toEqual({ gt: "" });
	});

	test("never inspects unknown creation outcomes or private execution sandboxes", async () => {
		inspectState.mockResolvedValue("missing");
		findSandboxes.mockResolvedValueOnce([
			candidate("unknown", {
				creationAttempt: {
					version: 1,
					key: "attempt",
					requestHash: "hash",
					createdAt: 0,
					provider: "boat",
					binding: { snapshotId: null, profile: null },
					policyKey: null,
					allocatedHandle: null,
				},
			}),
			candidate("private", {
				externalId: "_ploy:private-execution:v2:physical",
			}),
		]);

		await expect(reconcileProviderState()).resolves.toBe(0);
		expect(inspectState).not.toHaveBeenCalled();
		expect(retireMissing).not.toHaveBeenCalled();
	});

	test("keeps going when one record cannot be retired", async () => {
		inspectState.mockResolvedValue("missing");
		retireMissing
			.mockRejectedValueOnce(new Error("lifecycle busy"))
			.mockResolvedValueOnce("missing");
		findSandboxes.mockResolvedValueOnce([candidate("a"), candidate("b")]);

		await expect(reconcileProviderState()).resolves.toBe(1);
		expect(retireMissing).toHaveBeenCalledTimes(2);
	});
});
