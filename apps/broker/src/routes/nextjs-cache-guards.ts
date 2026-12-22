// Process-wide guards of the Next.js ISR cache: a circuit breaker that stops
// a stalled Redis from adding latency to every page view, and a sampled
// real-memory valve that stops ISR writes while the shared Redis is filling.

import { setNextjsCacheRedisMemory } from "@meetploy/instrumentation";

import type { NextjsCacheLimits } from "./nextjs-cache-scripts.js";
import type { Redis } from "ioredis";

/** `closed`: run normally. `probe`: the one half-open trial. `open`: skip. */
export type CircuitTicket = "closed" | "probe" | "open";
export type CircuitVerdict = "success" | "failure" | undefined;

/**
 * Opens after `circuitFailureThreshold` consecutive Redis failures (or a
 * {@link trip}, e.g. a connect that outlived the operation timeout), answers
 * every call without Redis for `circuitOpenMs`, then lets exactly one probe
 * through: its success closes the breaker, its failure reopens it.
 */
export class NextjsCacheCircuitBreaker {
	private failures = 0;
	private openUntil = 0;
	private probing = false;

	public constructor(
		private readonly limits: Pick<
			NextjsCacheLimits,
			"circuitFailureThreshold" | "circuitOpenMs"
		>,
		private readonly now: () => number = Date.now,
	) {}

	public get state(): "closed" | "open" | "half_open" {
		if (this.openUntil === 0) {
			return "closed";
		}
		return this.now() < this.openUntil || this.probing ? "open" : "half_open";
	}

	public acquire(): CircuitTicket {
		if (this.openUntil === 0) {
			return "closed";
		}
		if (this.now() < this.openUntil || this.probing) {
			return "open";
		}
		this.probing = true;
		return "probe";
	}

	/** A call without a verdict (it never reached Redis) frees the probe. */
	public settle(ticket: CircuitTicket, verdict: CircuitVerdict): void {
		if (ticket === "open") {
			return;
		}
		if (ticket === "probe") {
			this.probing = false;
		}
		if (verdict === "success") {
			this.failures = 0;
			this.openUntil = 0;
		} else if (verdict === "failure") {
			this.failures++;
			if (
				ticket === "probe" ||
				this.failures >= this.limits.circuitFailureThreshold
			) {
				this.trip();
			}
		}
	}

	public trip(): void {
		this.failures = 0;
		this.openUntil = this.now() + this.limits.circuitOpenMs;
	}
}

export interface RedisMemorySample {
	usedMemory: number;
	maxMemory: number;
}

export function parseRedisMemoryInfo(
	info: string,
): RedisMemorySample | undefined {
	const field = (name: string) => {
		const match = new RegExp(`^${name}:(\\d+)\\r?$`, "m").exec(info);
		return match ? Number(match[1]) : undefined;
	};
	const usedMemory = field("used_memory");
	if (usedMemory === undefined) {
		return undefined;
	}
	return { usedMemory, maxMemory: field("maxmemory") ?? 0 };
}

export interface NextjsCacheMemoryGuard {
	/** True while used_memory exceeds the configured share of maxmemory. */
	writesRefused: () => Promise<boolean>;
}

/**
 * Samples `INFO memory` at most every `memorySampleMs` (one request in flight,
 * cached in-process) and publishes the used/max gauges. A Redis without
 * maxmemory never refuses. A failed sample throws, so the write fails open.
 */
export function createRedisMemoryGuard(
	redis: Pick<Redis, "info">,
	limits: Pick<NextjsCacheLimits, "memorySampleMs" | "maxUsedMemoryRatio">,
	now: () => number = Date.now,
): NextjsCacheMemoryGuard {
	let sample: (RedisMemorySample & { at: number }) | undefined;
	let refreshing: Promise<RedisMemorySample & { at: number }> | undefined;

	const refresh = async () => {
		const parsed = parseRedisMemoryInfo(await redis.info("memory"));
		if (!parsed) {
			throw new Error("INFO memory has no used_memory");
		}
		setNextjsCacheRedisMemory(parsed.usedMemory, parsed.maxMemory);
		sample = { ...parsed, at: now() };
		return sample;
	};

	return {
		async writesRefused() {
			let current = sample;
			if (!current || now() - current.at >= limits.memorySampleMs) {
				refreshing ??= refresh().finally(() => {
					refreshing = undefined;
				});
				current = await refreshing;
			}
			return (
				current.maxMemory > 0 &&
				current.usedMemory > current.maxMemory * limits.maxUsedMemoryRatio
			);
		},
	};
}
