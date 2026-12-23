import {
	DB_SERVICE_TIMEOUT_MS,
	SERVICE_UNAVAILABLE_RUNTIME_CODE,
} from "@meetploy/shared";

/**
 * Longest a cache call of a request waits for the service, retries included. A
 * cache is read to save time, so waiting longer than this costs more than the
 * value is worth. A healthy service answers in a small fraction of it. It runs
 * from when the request can leave, which is once the worker stops computing.
 */
export const CACHE_TIME_LIMIT_MS = 1000;

/**
 * Bytes of a value that earn one more millisecond (about 4 MB per second).
 * Large values take longer to send, which does not make the service
 * unhealthy. The rate is far below what a healthy service reaches.
 */
export const CACHE_TRANSFER_BYTES_PER_MS = 4096;

/**
 * Limit for the largest values and the longest bursts, the same as for state
 * calls. Every attempt of a delivery's call has this limit from the start: a
 * delivery that fails uses up one of a few tries, so waiting is better.
 */
export const CACHE_MAX_TIME_LIMIT_MS = DB_SERVICE_TIMEOUT_MS;

/**
 * Last part of the time limit, on a timer of its own. When the worker was
 * busy computing, the timer and the answer are both due at once and the timer
 * would win. The second timer lets an answer that is already here be read.
 */
export const CACHE_LATE_ANSWER_MS = 50;

/**
 * Calls that start less than this apart count as one burst. A call past its
 * limit waits on for as long as the service keeps beginning answers to its
 * burst, never a whole time limit apart: it works through the calls and this
 * one's turn comes. Later calls do not count, or a stuck call would wait for
 * as long as others succeed.
 */
export const CACHE_BURST_MS = 500;

/**
 * How long calls of requests fail at once after one that got no answer. Long
 * enough that the calls of a request do not each wait in turn, short enough
 * that a recovered cache is used again soon.
 */
export const CACHE_PAUSE_MS = 3000;

/**
 * A call that fails this soon after another was answered does not start a
 * pause, so one lost connection costs one call. Shorter than the time limit: a
 * call that waited its whole limit always starts it, unless another call was
 * answered meanwhile.
 */
export const CACHE_RECENT_ANSWER_MS = 500;

/**
 * Cache runtime module loaded next to every deployment with cache bindings:
 * a Redis-backed ephemeral key-value store via the broker. Mirrors the
 * documented/emulator API (packages/shared/src/cache-runtime.ts), get/set with
 * an optional TTL in seconds, and rejects when the cache cannot be reached.
 *
 * The bindings are created per request, so the pause lives at module scope:
 * one per worker instance, for all its cache bindings, which share a service.
 * It is a timestamp that the next call compares, not a timer, and holds no
 * promise, because a request must not wait for another request's I/O.
 *
 * The short limit and the pause are for requests, waitUntil work included. The
 * wrapper runs what the platform delivers (queue messages, workflows, timers,
 * cron, email, auth hooks after the action) through runAsDelivery. That marks
 * the calls, not the bindings: customer code may keep a binding at module scope
 * and use it for both.
 */
export const CACHE_RUNTIME_CODE = `
import { AsyncLocalStorage } from "node:async_hooks";

${SERVICE_UNAVAILABLE_RUNTIME_CODE}

// Time is measured with performance, not Date: with cache components on, Next.js
// ends a prerender in which the current date is read.
const clock = () => performance.timeOrigin + performance.now();

// Calls of requests before this time fail at once; 0 when there is no pause.
let pausedUntil = 0;
// Holds true in all that a delivery's handler runs.
const deliveries = new AsyncLocalStorage();

export function runAsDelivery(handler) {
	return deliveries.run(true, handler);
}

// When a call was last answered completely.
let answeredAt = 0;
// Calls whose answer began to arrive, oldest answer first. An entry is dropped
// once a call that started no later was answered after it, so the last entry
// that belongs to a burst holds the burst's latest answer.
const progress = [];

function recordProgress(startedAt) {
	const at = clock();
	while (progress.length > 0 && progress[progress.length - 1].startedAt >= startedAt) progress.pop();
	while (progress.length > 0 && at - progress[0].at >= ${String(CACHE_TIME_LIMIT_MS)}) progress.shift();
	progress.push({ startedAt, at });
}

function startTimeLimit(startedAt, payloadBytes, isDelivery) {
	const controller = new AbortController();
	let sentAt;
	let timer;
	let late = false;
	const wait = (callback, ms) => {
		timer = setTimeout(() => {
			timer = setTimeout(callback, ${String(CACHE_LATE_ANSWER_MS)});
		}, Math.max(0, ms - ${String(CACHE_LATE_ANSWER_MS)}));
	};
	const abort = () => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
	const expire = () => {
		const now = clock();
		const remainingMs = sentAt + ${String(CACHE_MAX_TIME_LIMIT_MS)} - now;
		const latest = progress.findLast((answer) => answer.startedAt < startedAt + ${String(CACHE_BURST_MS)});
		if (remainingMs > 0 && latest && now - latest.at < ${String(CACHE_TIME_LIMIT_MS)}) {
			timer = setTimeout(expire, ${String(CACHE_BURST_MS)});
		} else if (remainingMs > 0 && isDelivery) {
			late = true;
			wait(abort, remainingMs);
		} else {
			abort();
		}
	};
	const allow = (bytes) => {
		sentAt ??= clock();
		const limitMs = Math.min(${String(CACHE_TIME_LIMIT_MS)} + bytes / ${String(CACHE_TRANSFER_BYTES_PER_MS)}, ${String(CACHE_MAX_TIME_LIMIT_MS)});
		clearTimeout(timer);
		wait(expire, sentAt + limitMs - clock());
	};
	// The request leaves when the worker is done computing, and so does this
	// timer. Time the worker spends before that is not the service's.
	timer = setTimeout(() => allow(payloadBytes), 0);
	return {
		signal: controller.signal,
		allow,
		stop: () => clearTimeout(timer),
		// A request would have given up by now. What a delivery still gets says
		// nothing about how requests fare, so it is not counted for them.
		isLate: () => late,
	};
}

async function fetchAnswer(startedAt, service, url, body, isDelivery) {
	let limit = startTimeLimit(startedAt, body.length, isDelivery);
	try {
		for (let attempt = 0; ; attempt++) {
			try {
				const response = await service.fetch(url, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body,
					signal: limit.signal,
				});
				if (!limit.isLate()) recordProgress(startedAt);
				limit.allow(body.length + (Number(response.headers.get("Content-Length")) || 0));
				const text = await response.text();
				return { ok: response.ok, status: response.status, text, isLate: limit.isLate() };
			} catch (error) {
				if (!error?.overloaded || attempt >= 2 || limit.signal.aborted) throw error;
				await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
				if (isDelivery) {
					limit.stop();
					limit = startTimeLimit(startedAt, body.length, isDelivery);
				}
			}
		}
	} finally {
		limit.stop();
	}
}

async function requestCache(service, url, payload) {
	const isDelivery = deliveries.getStore() === true;
	const body = JSON.stringify(payload);
	const now = clock();
	if (!isDelivery && now < pausedUntil) {
		throw createServiceUnavailableError("broker", new Error("cache calls are paused after a call without an answer"));
	}
	if (!isDelivery && pausedUntil > 0) {
		// This call tries again. The others keep failing at once meanwhile, and
		// if its request ends before it does, a later call tries instead.
		pausedUntil = now + ${String(CACHE_PAUSE_MS)};
	}
	try {
		const answer = await fetchAnswer(now, service, url, body, isDelivery);
		// Any answer in time counts, errors included: the service is there.
		if (!answer.isLate) {
			answeredAt = clock();
			pausedUntil = 0;
		}
		return answer;
	} catch (error) {
		// One failed call next to answered ones is no reason to skip the cache.
		const failedAt = clock();
		if (!isDelivery && answeredAt <= now && failedAt - answeredAt >= ${String(CACHE_RECENT_ANSWER_MS)}) {
			pausedUntil = failedAt + ${String(CACHE_PAUSE_MS)};
		}
		throw createServiceUnavailableError("broker", error);
	}
}

export function initializeCache(service, endpoint) {
	return {
		async get(key) {
			const answer = await requestCache(service, endpoint + "get", { key });
			if (!answer.ok) {
				throw new Error("Cache get failed (status " + answer.status + "): " + answer.text);
			}
			return JSON.parse(answer.text).value ?? null;
		},
		async set(key, value, options) {
			const answer = await requestCache(service, endpoint + "set", { key, value, ttl: options?.ttl ?? null });
			if (!answer.ok) {
				throw new Error("Cache set failed (status " + answer.status + "): " + answer.text);
			}
		},
	};
}`;
