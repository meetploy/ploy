import { fullHour, isFullHour } from "@meetploy/shared";

import type { AuthMarks, AuthRuntime } from "./types.js";

export const HOUR_MS = 3_600_000;

/** The time to store for something that happens now: its hour with request logs off. */
export function storedNow(rt: Pick<AuthRuntime, "anonymous">): string {
	return (rt.anonymous ? fullHour(Date.now()) : new Date()).toISOString();
}

/**
 * The end to store for something that lasts `durationMs` from `startMs`. With
 * request logs off it is the first full hour that is late enough for any start
 * in the same hour. An end that was only rounded up would tell whether a short
 * duration began late in its hour.
 */
export function storedEnd(
	rt: Pick<AuthRuntime, "anonymous">,
	startMs: number,
	durationMs: number,
): number {
	return rt.anonymous
		? fullHour(startMs).getTime() +
				(Math.ceil(durationMs / HOUR_MS) + 1) * HOUR_MS
		: startMs + durationMs;
}

/** Whether a stored time was cut to the hour, so that its exact one is a mark. */
export function isCutTime(time: string): boolean {
	return isFullHour(new Date(time));
}

export function authMarks(rt: Pick<AuthRuntime, "marks">): AuthMarks {
	if (!rt.marks) {
		throw new Error("Auth marks are not configured");
	}
	return rt.marks;
}

export function markKey(
	rt: Pick<AuthRuntime, "scope">,
	kind: "code" | "refresh" | "provider-refresh" | "provider-token" | "sign-in",
	id: string,
): string {
	return `ploy-auth:${rt.scope}:mark:${kind}:${id}`;
}
