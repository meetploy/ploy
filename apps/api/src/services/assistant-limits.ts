import { HTTPException } from "hono/http-exception";

import { consumeRateLimit } from "@meetploy/cache";

export const HISTORY_MAX_MESSAGES = 20;
export const HISTORY_MAX_CHARACTERS = 24_000;
export const TOOL_MAX_ROWS = 50;
export const TOOL_RESULTS_MAX_CHARACTERS = 60_000;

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

/** Cut without splitting a character in half. */
function cut(text: string, length: number): string {
	return text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "");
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
		recent.unshift({ role, content: cut(content, remaining) });
		remaining -= content.length;
	}
	return recent;
}

/**
 * Wraps the tools for one question. A tool returns a limited number of rows,
 * and all results together have a fixed size, since the model reads them again
 * with every step.
 */
export function limitToolResults() {
	let remaining = TOOL_RESULTS_MAX_CHARACTERS;
	return <Args extends object, Result>(run: (args: Args) => Promise<Result>) =>
		async (args: Args): Promise<Result | { note: string; content: string }> => {
			const result = await run(
				"limit" in args && typeof args.limit === "number"
					? { ...args, limit: Math.min(args.limit, TOOL_MAX_ROWS) }
					: args,
			);
			const text = JSON.stringify(result);
			if (text.length <= remaining) {
				remaining -= text.length;
				return result;
			}
			const content = cut(text, remaining);
			remaining = 0;
			return {
				note: "This result was cut, because the results for this question are too long. Answer with what is there and suggest a narrower question.",
				content,
			};
		};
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
