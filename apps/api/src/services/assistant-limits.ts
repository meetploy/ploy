import { HTTPException } from "hono/http-exception";

import { consumeRateLimit } from "@meetploy/cache";

export const HISTORY_MAX_MESSAGES = 20;
export const HISTORY_MAX_CHARACTERS = 24_000;
export const TOOL_MAX_ROWS = 50;
export const TOOL_RESULTS_MAX_CHARACTERS = 60_000;
export const TOOL_TEXT_MAX_CHARACTERS = 500;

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
 * Cut without splitting a character in half. NUL characters are left out,
 * since the model provider refuses a request that contains one.
 */
function cut(text: string, length: number): string {
	return text
		.replaceAll("\0", "")
		.slice(0, length)
		.replace(/[\uD800-\uDBFF]$/, "");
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

interface CutResult {
	cut: true;
	note: string;
	content: string;
}

/** What the dashboard shows of a tool result: nothing when it was cut. */
export function shownToolResult(result: unknown): unknown {
	const isCut =
		typeof result === "object" &&
		result !== null &&
		"cut" in result &&
		result.cut === true;
	return isCut ? undefined : result;
}

/**
 * Wraps the tools for one question. A tool returns a limited number of rows,
 * and all results and errors together have a fixed size, since the model reads
 * them again with every step. `whole` keeps a small result complete whatever the
 * other tools returned; only long texts in it are cut.
 */
export function limitToolResults() {
	let remaining = TOOL_RESULTS_MAX_CHARACTERS;
	const take = (text: string, length = text.length) => {
		const taken = cut(text, Math.min(length, remaining));
		remaining -= taken.length;
		return taken;
	};

	return <Args extends object, Result extends object>(
			run: (args: Args) => Promise<Result>,
			{ whole = false } = {},
		) =>
		async (args: Args): Promise<Result | CutResult> => {
			const requested =
				"limit" in args && typeof args.limit === "number" ? args.limit : null;
			let result: Result;
			try {
				result = await run(
					requested === null
						? args
						: {
								...args,
								limit: Math.min(
									Math.max(Math.round(requested), 1),
									TOOL_MAX_ROWS,
								),
							},
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(
					take(message, TOOL_TEXT_MAX_CHARACTERS) || "The tool failed.",
				);
			}
			if (whole) {
				return JSON.parse(
					JSON.stringify(result, (_, value: unknown) =>
						typeof value === "string"
							? cut(value, TOOL_TEXT_MAX_CHARACTERS)
							: value,
					),
				) as Result;
			}
			if (requested !== null && requested > TOOL_MAX_ROWS) {
				result = {
					...result,
					note: `A tool returns at most ${TOOL_MAX_ROWS} rows, so there can be more than these.`,
				};
			}
			const text = JSON.stringify(result);
			if (text.length <= remaining) {
				remaining -= text.length;
				return result;
			}
			const content = take(text);
			remaining = 0;
			return {
				cut: true,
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
