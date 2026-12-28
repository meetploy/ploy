// Wires the Next.js ISR cache for the broker: limits from the environment,
// its own lazy Redis client, the process-wide circuit breaker and memory
// valve, the runtime route handler and the sweeper. A configuration the cache
// must not run with (DB 0) disables it: the route then answers every call
// with a miss, so ISR deployments render normally. The runtime off switch
// (nextjs-cache-switch.ts) does the same without a restart.

import { logger } from "@meetploy/logger";

import {
	type ActiveProjectsCheck,
	recomputeNextjsCacheGlobal,
	startNextjsCacheSweeper,
} from "./nextjs-cache-sweeper.js";
import {
	createNextjsCacheSwitch,
	type NextjsCacheSwitch,
} from "./nextjs-cache-switch.js";
import {
	createRedisMemoryGuard,
	NextjsCacheCircuitBreaker,
} from "./routes/nextjs-cache-guards.js";
import {
	nextjsCacheConfigError,
	resolveNextjsCacheLimits,
} from "./routes/nextjs-cache-scripts.js";
import {
	connectOnFirstUse,
	createDisabledNextjsCacheHandler,
	createNextjsCacheRedis,
	createNextjsCacheRuntimeHandler,
	createNextjsCacheStore,
	createScopeVerifier,
	markNextjsCacheGloballyStale,
	withTimeout,
	type NextjsCacheConnection,
	type NextjsCacheScope,
} from "./routes/nextjs-cache.js";

import type { Context } from "hono";
import type { Redis } from "ioredis";

export interface NextjsCacheServiceOptions {
	env?: Record<string, string | undefined>;
	/** Whether the scope's project, organization and deployment are active. */
	checkScope: (scope: NextjsCacheScope) => Promise<boolean>;
	activeProjects?: ActiveProjectsCheck;
	connection?: NextjsCacheConnection;
	/** Reads the off-switch file; tests pass their own. */
	readSwitch?: (path: string) => Promise<string>;
}

export interface NextjsCacheService {
	handler: (c: Context) => Promise<Response>;
	/** The cache's client; absent while the cache is disabled. */
	redis?: Redis;
	disabledReason?: string;
	/** The runtime off switch; absent while the cache is disabled. */
	switch?: NextjsCacheSwitch;
	/** Starts the sweeper and the off-switch poller; returns their cleanup. */
	startSweeper: () => () => Promise<void>;
}

export function createNextjsCacheService(
	options: NextjsCacheServiceOptions,
): NextjsCacheService {
	const limits = resolveNextjsCacheLimits(options.env ?? process.env);
	const disabledReason = nextjsCacheConfigError(limits);
	if (disabledReason) {
		logger.error("Next.js ISR cache disabled at startup", {
			event: "nextjs_cache_disabled",
			reason: disabledReason,
		});
		return {
			handler: createDisabledNextjsCacheHandler(),
			disabledReason,
			startSweeper: () => async () => undefined,
		};
	}
	const redis = createNextjsCacheRedis(limits, options.connection);
	const connect = connectOnFirstUse(redis, () =>
		recomputeNextjsCacheGlobal(redis),
	);
	const cacheSwitch = createNextjsCacheSwitch(
		options.env ?? process.env,
		() =>
			withTimeout(
				(async () => {
					await connect();
					return await markNextjsCacheGloballyStale(redis, undefined, limits);
				})(),
				limits.operationTimeoutMs,
			),
		options.readSwitch,
	);
	const handler = createNextjsCacheRuntimeHandler({
		store: createNextjsCacheStore(redis, limits),
		limits,
		connect,
		breaker: new NextjsCacheCircuitBreaker(limits),
		memory: createRedisMemoryGuard(redis, limits),
		verifyScope: createScopeVerifier(options.checkScope, limits.scopeMemoMs),
		isDisabled: () => cacheSwitch.disabled(),
		revalidationCovered: () => cacheSwitch.revalidationsCovered(),
	});
	return {
		handler,
		redis,
		switch: cacheSwitch,
		startSweeper: () => {
			const stopSwitch = cacheSwitch.start();
			const stopSweeper = startNextjsCacheSweeper(
				redis,
				limits,
				options.activeProjects,
				() => cacheSwitch.disabled(),
			);
			return async () => {
				await Promise.all([stopSwitch(), stopSweeper()]);
			};
		},
	};
}
