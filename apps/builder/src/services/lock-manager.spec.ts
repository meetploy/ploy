import { expect, test } from "vitest";

import {
	getShutdownCause,
	isShutdownRequested,
	requestShutdown,
	runningDeployments,
	stopAcceptingDeployments,
} from "./lock-manager.js";

// Shutdown state is sticky for the process, so the steps share one test.
test("a drain keeps running deployments and the first abort cause wins", () => {
	const deployment = {
		deploymentId: "deployment",
		lockKey: "deployment:deployment",
		lockOwner: "owner",
		buildLockKey: null,
		buildLockOwner: null,
	};
	runningDeployments.set(deployment.deploymentId, deployment);

	stopAcceptingDeployments();
	expect(isShutdownRequested()).toBe(true);
	expect(getShutdownCause()).toBeNull();
	expect(deployment).not.toHaveProperty("shutdownRequested");

	requestShutdown("crash");
	requestShutdown("signal");
	expect(getShutdownCause()).toBe("crash");
	expect(runningDeployments.get("deployment")?.shutdownRequested).toBe(true);

	runningDeployments.clear();
});
