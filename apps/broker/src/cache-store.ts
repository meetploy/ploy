import { logger } from "@meetploy/logger";

import {
	DEFAULT_NEXTJS_CACHE_LIMITS,
	LUA_MEMORY_HELPERS,
	runNextjsCacheScript,
} from "./routes/nextjs-cache-scripts.js";

import type { Redis } from "ioredis";

const MIB = 1024 * 1024;
const DEFAULT_ORGANIZATION_LIMIT_BYTES = 64 * MIB;
/** No organization may hold more than this part of a small Redis. */
const MAX_SHARE_OF_REDIS = 1 / 4;
const REDIS_CONFIG_SAMPLE_MS = 60_000;
const LOG_INTERVAL_MS = 60_000;
/** Entries one script run may remove, so that it never blocks Redis for long. */
const REMOVE_LIMIT = 1000;

export type CacheStoreRedis = Pick<
	Redis,
	"get" | "set" | "setex" | "info" | "eval" | "evalsha"
>;

// KEYS: the entry, then two accounting keys of its organization:
//   sizes   hash: entry -> charged bytes, and '' -> their sum
//   order   sorted set: entry -> expiry (ms), or NEVER + time of the write
// They expire with the last entry, unless one has no expiry. An entry that
// Redis evicted by itself stays counted until its turn comes here.
const LUA_ACCOUNT = `${LUA_MEMORY_HELPERS}
local NEVER = 1e15
local entry, sizes, order = KEYS[1], KEYS[2], KEYS[3]
local function int(n) return string.format('%.0f', n) end
local function forget(member)
  local size = redis.call('HGET', sizes, member)
  redis.call('ZREM', order, member)
  if not size then return 0 end
  redis.call('HDEL', sizes, member)
  redis.call('HINCRBY', sizes, '', '-' .. size)
  return tonumber(size)
end
`;

// Returns `large` (nothing changed), `more` (still no room, run again), `fits`
// (there is room, but no value was given) or `stored`, and how many entries
// were removed before their expiry.
const SET_SCRIPT = `${LUA_ACCOUNT}
local ttl, value = ARGV[1], ARGV[6]
local limit, overhead, remove_limit = tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local cost = charge(tonumber(ARGV[5]), #entry, #entry, overhead)
if cost > limit then return {'large', 0} end
if redis.call('EXISTS', sizes) ~= redis.call('EXISTS', order) then
  redis.call('DEL', sizes, order)
end
local now = server_now()
local old = tonumber(redis.call('HGET', sizes, entry) or '0')
local others = tonumber(redis.call('HGET', sizes, '') or '0') - old
local early = 0
local function make_room()
  local handled, skipped = 0, 0
  while handled < remove_limit do
    local first = redis.call('ZRANGE', order, skipped, skipped + 15, 'WITHSCORES')
    if #first == 0 then return true end
    for i = 1, #first, 2 do
      local member, expired = first[i], tonumber(first[i + 1]) <= now
      if not expired and others + cost <= limit then return true end
      if member == entry then
        skipped = 1
      else
        redis.call('UNLINK', member)
        others = others - forget(member)
        handled = handled + 1
        if not expired then early = early + 1 end
      end
    end
  end
  return others + cost <= limit
end
if not make_room() then return {'more', early} end
if not value then return {'fits', early} end
local score = NEVER + now
if ttl == '' then
  redis.call('SET', entry, value)
else
  redis.call('SET', entry, value, 'EX', ttl)
  score = now + tonumber(ttl) * 1000
end
redis.call('HSET', sizes, entry, int(cost), '', int(others + cost))
redis.call('ZADD', order, int(score), entry)
local last = tonumber(redis.call('ZRANGE', order, -1, -1, 'WITHSCORES')[2])
for _, key in ipairs({sizes, order}) do
  if last >= NEVER then
    redis.call('PERSIST', key)
  else
    redis.call('PEXPIREAT', key, int(last))
  end
end
return {'stored', early}
`;

const DELETE_SCRIPT = `${LUA_ACCOUNT}
redis.call('DEL', entry)
forget(entry)
if redis.call('EXISTS', order) == 0 then redis.call('DEL', sizes) end
`;

function configuredLimit(): number {
	const raw = process.env.CACHE_ORGANIZATION_LIMIT_BYTES?.trim() ?? "";
	return /^[1-9]\d*$/.test(raw)
		? Number(raw)
		: DEFAULT_ORGANIZATION_LIMIT_BYTES;
}

/**
 * The bytes each organization may hold, or undefined when there is no limit: a
 * Redis without `maxmemory` never fills up, and one with an `allkeys-*` policy
 * makes room for every write by itself.
 */
function organizationLimit(memoryInfo: string): number | undefined {
	const maxMemory = Number(/^maxmemory:(\d+)/m.exec(memoryInfo)?.[1] ?? 0);
	return maxMemory === 0 || /^maxmemory_policy:allkeys-/m.test(memoryInfo)
		? undefined
		: Math.min(configuredLimit(), Math.floor(maxMemory * MAX_SHARE_OF_REDIS));
}

export interface CacheStore {
	/** False when the value alone is larger than the organization's limit. */
	set: (
		organizationId: string,
		key: string,
		value: string,
		ttlSeconds?: number,
	) => Promise<boolean>;
	delete: (organizationId: string, key: string) => Promise<void>;
}

/**
 * Customer cache entries. They share Redis with the platform's streams and
 * queues, so each organization has its own fixed limit. A write that does not
 * fit removes entries of the same organization, the ones that expire soonest
 * first and those without expiry last, oldest first.
 */
export function createCacheStore(
	redis: CacheStoreRedis,
	now: () => number = Date.now,
): CacheStore {
	let sample: { at: number; limit: Promise<number | undefined> } | undefined;
	let logged = { at: 0, organizations: new Set<string>() };

	const currentLimit = async (): Promise<number | undefined> => {
		if (!sample || now() - sample.at >= REDIS_CONFIG_SAMPLE_MS) {
			sample = {
				at: now(),
				limit: redis.info("memory").then(organizationLimit),
			};
		}
		const { limit } = sample;
		try {
			return await limit;
		} catch {
			sample = undefined;
			return undefined;
		}
	};

	const logLimitReached = (
		organizationId: string,
		details: Record<string, unknown>,
	): void => {
		if (now() - logged.at >= LOG_INTERVAL_MS) {
			logged = { at: now(), organizations: new Set() };
		}
		if (!logged.organizations.has(organizationId)) {
			logged.organizations.add(organizationId);
			logger.warn("Cache limit of an organization reached", {
				organizationId,
				...details,
			});
		}
	};

	const accountKeys = (organizationId: string) => [
		`cache-usage:${organizationId}:sizes`,
		`cache-usage:${organizationId}:order`,
	];

	return {
		async set(organizationId, key, value, ttlSeconds) {
			const limitBytes = await currentLimit();
			if (limitBytes === undefined) {
				if (ttlSeconds === undefined) {
					await redis.set(key, value);
				} else {
					await redis.setex(key, ttlSeconds, value);
				}
				return true;
			}

			let removedEntries = 0;
			const run = async (...parts: string[]): Promise<string> => {
				const [outcome, removed] = (await runNextjsCacheScript(
					redis,
					SET_SCRIPT,
					3,
					key,
					...accountKeys(organizationId),
					ttlSeconds ?? "",
					limitBytes,
					DEFAULT_NEXTJS_CACHE_LIMITS.entryOverheadBytes,
					REMOVE_LIMIT,
					Buffer.byteLength(value),
					...parts,
				)) as [string, number];
				removedEntries += removed;
				return outcome;
			};
			let outcome = await run(value);
			while (outcome === "more") {
				// Without the value, which may be large, until there is room.
				outcome = await run();
				if (outcome === "fits") {
					outcome = await run(value);
				}
			}

			const stored = outcome === "stored";
			if (!stored || removedEntries > 0) {
				logLimitReached(organizationId, {
					limitBytes,
					stored,
					removedEntries,
				});
			}
			return stored;
		},
		async delete(organizationId, key) {
			await runNextjsCacheScript(
				redis,
				DELETE_SCRIPT,
				3,
				key,
				...accountKeys(organizationId),
			);
		},
	};
}
