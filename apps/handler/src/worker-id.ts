import type { ResolvedDeployment } from "./api.js";

/**
 * Naming convention for dynamically loaded user worker isolates.
 *
 * The main dispatcher worker loads user workers via the worker loader using
 * this id, and workerd reports it as `scriptName` on the tail trace events
 * those workers emit. tail.ts relies on the prefix to tell user-worker events
 * apart from the dispatcher's own events.
 */
export const USER_WORKER_ID_PREFIX = "d-";

export function userWorkerId(projectId: string, deploymentId: string): string {
	return `${USER_WORKER_ID_PREFIX}${projectId}-${deploymentId}`;
}

export function isUserWorkerScriptName(
	scriptName: string | null | undefined,
): boolean {
	return scriptName?.startsWith(USER_WORKER_ID_PREFIX) === true;
}

export function userWorkerDeploymentId(
	scriptName: string | null | undefined,
): string | undefined {
	return scriptName?.match(/^d-[A-Za-z0-9_]+-([A-Za-z0-9_]+)(?:-|$)/)?.[1];
}

/** The project of a user worker, from its loader id (`d-<project>-<deployment>…`). */
export function userWorkerProjectId(
	scriptName: string | null | undefined,
): string | undefined {
	return scriptName?.match(/^d-([A-Za-z0-9_]+)-[A-Za-z0-9_]/)?.[1];
}

/** Resource bindings are capabilities retained by a cached worker isolate. */
export function workerBindingIdentity(
	deployment: Pick<ResolvedDeployment, "authBinding" | "databaseBindings">,
): string {
	return JSON.stringify([
		deployment.authBinding?.databaseId ?? null,
		(deployment.databaseBindings ?? [])
			.map((binding) => `${binding.bindingName}:${binding.databaseId}`)
			.sort(),
	]);
}
