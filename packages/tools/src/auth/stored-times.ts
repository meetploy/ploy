import { fullHour, isFullHour } from "@meetploy/shared";

import type { AuthMarks, AuthRuntime } from "./types.js";

export const HOUR_MS = 3_600_000;

/** The time to store for something that happens now: its hour with request logs off. */
export function storedNow(rt: Pick<AuthRuntime, "anonymous">): string {
	return (rt.anonymous ? fullHour(Date.now()) : new Date()).toISOString();
}

/** The end to store for something that ends at `ms`: the end of that hour with request logs off. */
export function storedEnd(
	rt: Pick<AuthRuntime, "anonymous">,
	ms: number,
): number {
	return rt.anonymous ? fullHour(ms + HOUR_MS - 1).getTime() : ms;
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
