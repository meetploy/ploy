import { beforeEach, expect, test, vi } from "vitest";

import {
	AUTO_REDEPLOY_NOTICE,
	BUILDER_CRASH_REASON,
	BUILDER_RESTART_REASON,
	failInterruptedDeployments,
} from "./interrupted-deployments.js";
import { requestShutdown, runningDeployments } from "./lock-manager.js";

const recordOperation = vi.hoisted(() => vi.fn());
vi.mock("@meetploy/instrumentation", () => ({
	recordPlatformOperation: recordOperation,
}));

const BUILDER_SHUTDOWN_MESSAGE = `${BUILDER_RESTART_REASON} Redeploy to try again.`;

const {
	renew,
	release,
	returning,
	set,
	report,
	log,
	selects,
	insert,
	neMock,
	notLikeMock,
} = vi.hoisted(() => ({
	renew: vi.fn(),
	release: vi.fn(),
	returning: vi.fn(),
	set: vi.fn(),
	report: vi.fn(),
	log: vi.fn(),
	selects: [] as unknown[][],
	insert: vi.fn(),
	neMock: vi.fn(),
	notLikeMock: vi.fn(),
}));

vi.mock("@meetploy/db", () => ({
	and: vi.fn(),
	count: vi.fn(),
	eq: vi.fn(),
	gt: vi.fn(),
	inArray: vi.fn(),
	like: vi.fn(),
	ne: neMock,
	notLike: notLikeMock,
	db: {
		update: () => ({
			set: (values: unknown) => {
				set(values);
				const result = Promise.resolve();
				return { where: () => Object.assign(result, { returning }) };
			},
		}),
		select: () => ({
			from: () => ({
				where: () => {
					const result = Promise.resolve(selects.shift() ?? []);
					return Object.assign(result, { limit: () => result });
				},
			}),
		}),
		insert: () => ({
			values: (values: unknown) => ({
				returning: () => Promise.resolve(insert(values) ?? []),
			}),
		}),
	},
	tables: { deployment: {} },
	DeploymentStatus: {
		PENDING: "pending",
		SYNCING: "syncing",
		BUILDING: "building",
		UPLOADING: "uploading",
		FAILURE: "failure",
	},
	acquireLock: vi.fn(),
	renewLock: renew,
	releaseLock: release,
	forceReleaseLock: vi.fn(),
	hasErrorCode: vi.fn(),
}));
vi.mock("./timeout-manager.js", () => ({
	reportDeploymentFailure: report,
}));
vi.mock("../utils/add-log-entry.js", () => ({ addLogEntry: log }));

beforeEach(() => {
	vi.resetAllMocks();
	selects.length = 0;
	runningDeployments.clear();
	runningDeployments.set("deployment", {
		deploymentId: "deployment",
		lockKey: "deployment:deployment",
		lockOwner: "owner",
		buildLockKey: "deployment:branch:project:main",
		buildLockOwner: "owner",
		shutdownRequested: true,
	});
	renew.mockResolvedValue(true);
	release.mockResolvedValue(undefined);
	returning.mockResolvedValue([{ id: "deployment" }]);
	report.mockResolvedValue(undefined);
});

test("fails a deployment still running at exit and releases its branch lock", async () => {
	expect(await failInterruptedDeployments()).toBe(1);
	expect(set).toHaveBeenCalledWith(
		expect.objectContaining({
			status: "failure",
			errorMessage: BUILDER_SHUTDOWN_MESSAGE,
		}),
	);
	expect(log).toHaveBeenCalledWith(
		"deployment",
		"error",
		`Deployment failed: ${BUILDER_SHUTDOWN_MESSAGE}`,
	);
	expect(report).toHaveBeenCalledWith(
		{ id: "deployment" },
		"Builder restarted mid-deploy",
	);
	expect(release.mock.calls).toEqual([
		["deployment:branch:project:main", "owner"],
		["deployment:deployment", "owner"],
	]);
	expect(runningDeployments.size).toBe(0);
});

test("leaves a deployment another builder took over alone", async () => {
	renew.mockResolvedValue(false);
	expect(await failInterruptedDeployments()).toBe(0);
	expect(set).not.toHaveBeenCalled();
	// Owner-scoped releases are no-ops for locks this builder no longer holds.
	expect(release).toHaveBeenCalledWith("deployment:deployment", "owner");
});

test("releases locks even when the deployment can't be marked failed", async () => {
	returning.mockRejectedValue(new Error("database unavailable"));
	expect(await failInterruptedDeployments()).toBe(0);
	expect(release).toHaveBeenCalledWith(
		"deployment:branch:project:main",
		"owner",
	);
	expect(release).toHaveBeenCalledWith("deployment:deployment", "owner");
});

test("does not report a deployment that already finished", async () => {
	returning.mockResolvedValue([]);
	expect(await failInterruptedDeployments()).toBe(0);
	expect(report).not.toHaveBeenCalled();
	expect(release).toHaveBeenCalledTimes(2);
});

const interrupted = {
	id: "deployment",
	projectId: "project",
	commitSha: "abc1234",
	commitMessage: "feat: x",
	branch: "main",
	sanitizedBranch: "main",
	prNumber: null,
	url: "app--abc1234",
	clearCache: false,
	createdAt: new Date("2026-10-10T10:00:00Z"),
};

test("queues a fresh deployment of the same commit after a builder restart", async () => {
	selects.push([interrupted], [{ n: 0 }], [{ n: 0 }]);
	insert.mockReturnValue([{ id: "retry" }]);
	expect(await failInterruptedDeployments()).toBe(1);
	expect(insert).toHaveBeenCalledWith({
		projectId: "project",
		commitSha: "abc1234",
		commitMessage: "feat: x",
		branch: "main",
		sanitizedBranch: "main",
		prNumber: null,
		status: "pending",
		url: "app--abc1234",
		clearCache: false,
	});
	// The superseded check excludes the interrupted attempt itself.
	expect(neMock).toHaveBeenCalledWith(undefined, "deployment");
	const message = `${BUILDER_RESTART_REASON} ${AUTO_REDEPLOY_NOTICE}`;
	expect(set).toHaveBeenLastCalledWith({ errorMessage: message });
	expect(log).toHaveBeenCalledWith(
		"deployment",
		"error",
		`Deployment failed: ${message}`,
	);
});

test("does not redeploy when a newer deployment of the branch exists", async () => {
	selects.push([interrupted], [{ n: 1 }]);
	expect(await failInterruptedDeployments()).toBe(1);
	expect(insert).not.toHaveBeenCalled();
	expect(log).toHaveBeenCalledWith(
		"deployment",
		"error",
		`Deployment failed: ${BUILDER_SHUTDOWN_MESSAGE}`,
	);
});

test("stops redeploying a commit after its automatic redeploys", async () => {
	selects.push([interrupted], [{ n: 0 }], [{ n: 2 }]);
	expect(await failInterruptedDeployments()).toBe(1);
	expect(insert).not.toHaveBeenCalled();
	// Attempts interrupted by a rollout never count against the limit.
	expect(notLikeMock).toHaveBeenCalledWith(
		undefined,
		`${BUILDER_RESTART_REASON}%`,
	);
});

// Last: the shutdown cause is sticky for the builder's lifetime.

test("records the terminal recovery once even when reporting fails and recovery runs again", async () => {
	report.mockRejectedValue(new Error("report unavailable"));
	expect(await failInterruptedDeployments()).toBe(1);
	expect(await failInterruptedDeployments()).toBe(0);
	expect(recordOperation.mock.calls).toEqual([["deployment", "failure"]]);
});

test("does not count cancellation or another writer's terminal outcome", async () => {
	returning.mockResolvedValue([]);
	expect(await failInterruptedDeployments()).toBe(0);
	expect(recordOperation).not.toHaveBeenCalled();
});

test("does not count failed DB writes or lost ownership", async () => {
	renew.mockResolvedValue(false);
	expect(await failInterruptedDeployments()).toBe(0);
	expect(recordOperation).not.toHaveBeenCalled();
});

test("reports a builder crash as such", async () => {
	requestShutdown("crash");
	selects.push([interrupted], [{ n: 0 }], [{ n: 0 }]);
	insert.mockReturnValue([{ id: "retry" }]);
	expect(await failInterruptedDeployments()).toBe(1);
	expect(set).toHaveBeenLastCalledWith({
		errorMessage: `${BUILDER_CRASH_REASON} ${AUTO_REDEPLOY_NOTICE}`,
	});
});
