import type { Workspace } from "@/types.js";

export const ACTIVE_RUN_LEASE_MS = 10 * 60 * 1000;

export interface ActiveRunLockFields extends Record<string, unknown> {
	activeRunId: string | null;
	activeRunStartedAt: number | null;
	activeRunLeaseExpiresAt: number | null;
}

export function createActiveRunLock(
	runId: string,
	now = Date.now(),
	startedAt = now,
): ActiveRunLockFields {
	return {
		activeRunId: runId,
		activeRunStartedAt: startedAt,
		activeRunLeaseExpiresAt: now + ACTIVE_RUN_LEASE_MS,
	};
}

export function clearActiveRunLock(): ActiveRunLockFields {
	return {
		activeRunId: null,
		activeRunStartedAt: null,
		activeRunLeaseExpiresAt: null,
	};
}

export function hasValidActiveRunLock(
	workspace: Workspace,
	now = Date.now(),
): boolean {
	if (!workspace.activeRunId) {
		return false;
	}

	if (typeof workspace.activeRunLeaseExpiresAt !== "number") {
		return false;
	}

	return workspace.activeRunLeaseExpiresAt > now;
}

export function isStaleActiveRunLock(
	workspace: Workspace,
	now = Date.now(),
): boolean {
	return (
		Boolean(workspace.activeRunId) && !hasValidActiveRunLock(workspace, now)
	);
}
