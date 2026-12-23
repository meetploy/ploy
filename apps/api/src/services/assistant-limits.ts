import { HTTPException } from "hono/http-exception";

import { consumeRateLimit } from "@meetploy/cache";

export const HISTORY_MAX_MESSAGES = 20;
export const HISTORY_MAX_CHARACTERS = 24_000;

/** Questions allowed per window; the user's own limits are counted first. */
export const ASSISTANT_LIMITS = {
	user: [
		{ limit: 20, windowSeconds: 10 * 60 },
		{ limit: 200, windowSeconds: 24 * 60 * 60 },
	],
	organization: [
		{ limit: 60, windowSeconds: 10 * 60 },
		{ limit: 1000, windowSeconds: 24 * 60 * 60 },
	],
};

interface HistoryMessage {
	role: "user" | "assistant";
	content: string;
}

/**
 * The most recent part of a conversation. The dashboard sends all of it; the
 * model gets the latest messages within a fixed size, and the oldest one that
 * does not fit is cut.
 */
export function recentHistory(history: HistoryMessage[]): HistoryMessage[] {
	const recent: HistoryMessage[] = [];
	let remaining = HISTORY_MAX_CHARACTERS;
	for (const { role, content } of history
		.slice(-HISTORY_MAX_MESSAGES)
		.reverse()) {
		if (remaining <= 0) {
			break;
		}
		recent.unshift({ role, content: content.slice(0, remaining) });
		remaining -= content.length;
	}
	return recent;
}

/** Counts a question for the user and the organization. */
export async function assertAssistantLimit(
	userId: string,
	organizationId: string,
): Promise<void> {
	for (const [scope, id] of [
		["user", userId],
		["organization", organizationId],
	] as const) {
		for (const { limit, windowSeconds } of ASSISTANT_LIMITS[scope]) {
			const result = await consumeRateLimit(
				`assistant:${scope}:${windowSeconds}:${id}`,
				limit,
				windowSeconds,
			);
			if (result.allowed) {
				continue;
			}
			if (result.unavailable) {
				throw new HTTPException(503, {
					message: "The assistant is not available right now. Try again soon.",
				});
			}
			const minutes = Math.ceil(result.retryAfter / 60);
			const wait =
				minutes > 90
					? `${Math.ceil(minutes / 60)} hours`
					: `${minutes} minute${minutes === 1 ? "" : "s"}`;
			throw new HTTPException(429, {
				message: `${
					scope === "user" ? "You have" : "Your organization has"
				} reached the limit for assistant questions. Try again in ${wait}.`,
			});
		}
	}
}
