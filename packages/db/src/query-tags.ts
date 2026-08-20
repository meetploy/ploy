import { AsyncLocalStorage } from "node:async_hooks";

import { isSpanContextValid, trace, TraceFlags } from "@opentelemetry/api";

import { logger } from "@meetploy/logger";

import type { PoolClient } from "pg";

export interface QueryTags {
	application?: string;
	action?: string;
	controller?: string;
	db_driver?: string;
	framework?: string;
	route?: string;
	traceparent?: string;
	tracestate?: string;
}

const queryTagStorage = new AsyncLocalStorage<QueryTags>();
let processTags: QueryTags = {};
const SLOW_QUERY_MS = Number(process.env.DB_SLOW_QUERY_MS ?? "500");

function encode(value: string): string {
	return encodeURIComponent(value).replace(
		/[!'()*]/g,
		(character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

function serialize(tags: QueryTags): string {
	const entries = Object.entries(tags)
		.filter((entry): entry is [string, string] => Boolean(entry[1]))
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([key, value]) => `${encode(key)}='${encode(value)}'`);

	return entries.length > 0 ? `/*${entries.join(",")}*/` : "";
}

function getTraceContext(): Pick<QueryTags, "traceparent" | "tracestate"> {
	const spanContext = trace.getActiveSpan()?.spanContext();
	if (
		!spanContext ||
		!isSpanContextValid(spanContext) ||
		!(spanContext.traceFlags & TraceFlags.SAMPLED)
	) {
		return {};
	}

	const flags = spanContext.traceFlags.toString(16).padStart(2, "0");
	return {
		traceparent: `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`,
		...(spanContext.traceState
			? { tracestate: spanContext.traceState.serialize() }
			: {}),
	};
}

function getTags(includeContext: boolean): QueryTags {
	if (!includeContext) {
		return processTags;
	}

	return {
		...processTags,
		...queryTagStorage.getStore(),
		...getTraceContext(),
	};
}

export function setQueryTags(tags: QueryTags): void {
	processTags = { ...tags };
}

export function withQueryTags<T>(tags: QueryTags, fn: () => T): T {
	return queryTagStorage.run(
		{
			...queryTagStorage.getStore(),
			...tags,
		},
		fn,
	);
}

export function getQueryTagComment(): string {
	return serialize(getTags(true));
}

function tag(text: string, includeContext: boolean): string {
	if (text.includes("/*") || text.includes("--")) {
		return text;
	}

	const comment = serialize(getTags(includeContext));
	return comment ? `${text} ${comment}` : text;
}

function createQueryObserver(tags: QueryTags) {
	const startedAt = performance.now();
	let finished = false;

	return (error?: unknown) => {
		if (finished) {
			return;
		}
		finished = true;

		const durationMs = performance.now() - startedAt;
		if (durationMs < SLOW_QUERY_MS && !error) {
			return;
		}

		logger.warn("Slow or failed database query", {
			...(error && typeof error === "object"
				? {
						errorName:
							"name" in error && typeof error.name === "string"
								? error.name
								: undefined,
						errorCode:
							"code" in error && typeof error.code === "string"
								? error.code
								: undefined,
					}
				: {}),
			durationMs: Math.round(durationMs),
			application: tags.application,
			action: tags.action,
			route: tags.route,
			traceId: tags.traceparent?.split("-")[1],
		});
	};
}

const PATCHED = Symbol.for("meetploy.db.queryTagPatched");

export function patchClientQuery(client: PoolClient): void {
	const target = client as unknown as Record<symbol, unknown> & {
		query: (...args: unknown[]) => unknown;
	};
	if (target[PATCHED]) {
		return;
	}
	target[PATCHED] = true;

	const original = client.query.bind(client);
	target.query = function (config: unknown, ...rest: unknown[]) {
		const tags = getTags(true);
		const observe = createQueryObserver(tags);
		if (typeof config === "string") {
			config = tag(config, true);
		} else if (
			config &&
			typeof config === "object" &&
			typeof (config as { text?: unknown }).text === "string" &&
			typeof (config as { submit?: unknown }).submit !== "function"
		) {
			const query = config as { name?: string; text: string };
			config = {
				...query,
				text: tag(query.text, !query.name),
			};
		}

		const callbackIndex = rest.findIndex(
			(argument) => typeof argument === "function",
		);
		if (callbackIndex >= 0) {
			const callback = rest[callbackIndex] as (...args: unknown[]) => unknown;
			rest[callbackIndex] = (error: unknown, ...args: unknown[]) => {
				observe(error);
				return callback(error, ...args);
			};
		}

		try {
			const result = original(config as never, ...(rest as never[])) as unknown;
			if (callbackIndex >= 0) {
				return result;
			}
			if (
				result &&
				typeof result === "object" &&
				"then" in result &&
				typeof result.then === "function"
			) {
				return Promise.resolve(result).then(
					(value) => {
						observe();
						return value;
					},
					(error: unknown) => {
						observe(error);
						throw error;
					},
				);
			}

			observe();
			return result;
		} catch (error) {
			observe(error);
			throw error;
		}
	};
}
