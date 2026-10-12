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
} = vi.hoisted(() => ({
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

vi.mock("./boat-runtime.js", () => {
	class BoatRuntime {
		listPloySandboxes = listPloySandboxes;
		destroy = boatDestroy;
	}
	return { BoatRuntime };
});

vi.mock("./manager.js", async () => {
	const { BoatRuntime } = await import("./boat-runtime.js");
	return {
		manager: { destroy, stop, hasRunningProcesses },
		runtime: new BoatRuntime(),
	};
});

const { sweepRetention, sweepAbandonedBuilds } = await import("./retention.js");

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

	test("destroys every live sandbox of a deleted project", async () => {
		findProjects.mockResolvedValue([{ id: "gone" }]);
		findSandboxes.mockResolvedValueOnce([row("a", "gone"), row("b", "gone")]);
		await sweepRetention(0);

		expect(findSandboxes.mock.calls[0][0].where).toEqual({
			projectId: { in: ["gone"] },
			status: { ne: "destroyed" },
		});
		expect(destroy).toHaveBeenCalledTimes(2);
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
