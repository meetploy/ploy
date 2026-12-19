// Limits, key layout and Lua scripts of the Next.js ISR cache.
//
// The cache shares one Redis instance with broker streams and queues, so every
// write is admitted by a Lua script that enforces, atomically: a maximum entry
// size, a per-project byte quota (entries and tag records), a per-project tag
// count, and a global ceiling for all ISR bytes. Entries, tag records and
// locks always carry a TTL; the accounting keys never do, so `volatile-lru`
// cannot evict the counters admission depends on. See
// docs/plans/nextjs-isr.md, "M0 findings" d.

import { createHash } from "node:crypto";

import type { Redis } from "ioredis";

const MIB = 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type NextjsCacheScriptRedis = Pick<Redis, "eval" | "evalsha">;

const scriptShas = new Map<string, string>();

/**
 * Runs a script by its SHA1 so a call sends only the arguments, and loads it
 * with EVAL once Redis reports it unknown (first use, restart, SCRIPT FLUSH).
 */
export async function runNextjsCacheScript(
	redis: NextjsCacheScriptRedis,
	script: string,
	numKeys: number,
	...args: (string | number)[]
): Promise<unknown> {
	let sha = scriptShas.get(script);
	if (!sha) {
		sha = createHash("sha1").update(script).digest("hex");
		scriptShas.set(script, sha);
	}
	try {
		return await redis.evalsha(sha, numKeys, ...args);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("NOSCRIPT")) {
			return await redis.eval(script, numKeys, ...args);
		}
		throw error;
	}
}

export interface NextjsCacheLimits {
	/** Logical Redis database holding every ISR key. */
	redisDb: number;
	/** Per-command timeout of the ISR Redis client. */
	commandTimeoutMs: number;
	/** Bound on one route's whole Redis work. */
	operationTimeoutMs: number;
	/** Largest stored value, in bytes. */
	maxEntryBytes: number;
	/** Bytes one project may hold: entries plus tag records. */
	projectQuotaBytes: number;
	/** Bytes all projects together may hold. */
	globalCeilingBytes: number;
	/** Accounted per entry or tag record on top of its value. */
	entryOverheadBytes: number;
	/** Tag records one project may hold. */
	maxTags: number;
	/** Longest tag, in characters (Next's own limit). */
	maxTagLength: number;
	/** Tags one request may read or revalidate. */
	maxTagsPerRequest: number;
	/** Longest cache key or lock URL, in characters, before hashing. */
	maxKeyLength: number;
	minEntryTtlMs: number;
	maxEntryTtlMs: number;
	tagTtlMs: number;
	lockTtlMs: number;
	/** Locks one project may take per lock TTL window. */
	maxLocksPerWindow: number;
	/** Expired index members a write purges. */
	purgeLimit: number;
	/** Own entries a write may evict to fit the project quota. */
	evictLimit: number;
	/** How long a positive scope check serves read actions. */
	scopeMemoMs: number;
	sweepIntervalMs: number;
}

export const DEFAULT_NEXTJS_CACHE_LIMITS: NextjsCacheLimits = {
	redisDb: 1,
	commandTimeoutMs: 500,
	operationTimeoutMs: 1500,
	maxEntryBytes: MIB,
	projectQuotaBytes: 64 * MIB,
	globalCeilingBytes: 256 * MIB,
	entryOverheadBytes: 256,
	maxTags: 10_000,
	maxTagLength: 256,
	maxTagsPerRequest: 512,
	maxKeyLength: 8192,
	minEntryTtlMs: HOUR_MS,
	maxEntryTtlMs: 7 * DAY_MS,
	tagTtlMs: 30 * DAY_MS,
	lockTtlMs: 30_000,
	maxLocksPerWindow: 1000,
	purgeLimit: 32,
	evictLimit: 32,
	scopeMemoMs: 10_000,
	sweepIntervalMs: 5 * 60 * 1000,
};

const LIMIT_ENV: Record<keyof NextjsCacheLimits, string> = {
	redisDb: "NEXTJS_CACHE_REDIS_DB",
	commandTimeoutMs: "NEXTJS_CACHE_COMMAND_TIMEOUT_MS",
	operationTimeoutMs: "NEXTJS_CACHE_OPERATION_TIMEOUT_MS",
	maxEntryBytes: "NEXTJS_CACHE_MAX_ENTRY_BYTES",
	projectQuotaBytes: "NEXTJS_CACHE_PROJECT_QUOTA_BYTES",
	globalCeilingBytes: "NEXTJS_CACHE_GLOBAL_CEILING_BYTES",
	entryOverheadBytes: "NEXTJS_CACHE_ENTRY_OVERHEAD_BYTES",
	maxTags: "NEXTJS_CACHE_MAX_TAGS",
	maxTagLength: "NEXTJS_CACHE_MAX_TAG_LENGTH",
	maxTagsPerRequest: "NEXTJS_CACHE_MAX_TAGS_PER_REQUEST",
	maxKeyLength: "NEXTJS_CACHE_MAX_KEY_LENGTH",
	minEntryTtlMs: "NEXTJS_CACHE_MIN_ENTRY_TTL_MS",
	maxEntryTtlMs: "NEXTJS_CACHE_MAX_ENTRY_TTL_MS",
	tagTtlMs: "NEXTJS_CACHE_TAG_TTL_MS",
	lockTtlMs: "NEXTJS_CACHE_LOCK_TTL_MS",
	maxLocksPerWindow: "NEXTJS_CACHE_MAX_LOCKS_PER_WINDOW",
	purgeLimit: "NEXTJS_CACHE_PURGE_LIMIT",
	evictLimit: "NEXTJS_CACHE_EVICT_LIMIT",
	scopeMemoMs: "NEXTJS_CACHE_SCOPE_MEMO_MS",
	sweepIntervalMs: "NEXTJS_CACHE_SWEEP_INTERVAL_MS",
};

/**
 * Limits from `NEXTJS_CACHE_*` overrides. A missing or malformed value keeps
 * its default, so a typo never lifts a limit. Every TTL stays positive.
 */
export function resolveNextjsCacheLimits(
	env: Record<string, string | undefined> = process.env,
): NextjsCacheLimits {
	const limits = { ...DEFAULT_NEXTJS_CACHE_LIMITS };
	for (const field of Object.keys(LIMIT_ENV) as (keyof NextjsCacheLimits)[]) {
		const raw = env[LIMIT_ENV[field]];
		if (raw === undefined || !/^\d+$/.test(raw.trim())) {
			continue;
		}
		const value = Number(raw.trim());
		const minimum = field === "redisDb" || field.endsWith("Limit") ? 0 : 1;
		if (Number.isSafeInteger(value) && value >= minimum) {
			limits[field] = value;
		}
	}
	if (limits.minEntryTtlMs > limits.maxEntryTtlMs) {
		limits.minEntryTtlMs = limits.maxEntryTtlMs;
	}
	return limits;
}

/**
 * `NEXTJS_CACHE_DISABLED=true` (or `1`) turns the ISR cache off: the broker
 * then answers every call as a failed one and never opens the ISR client.
 */
export function nextjsCacheDisabled(
	env: Record<string, string | undefined> = process.env,
): boolean {
	const value = env.NEXTJS_CACHE_DISABLED?.trim().toLowerCase();
	return value === "true" || value === "1";
}

/** clamp(2 × revalidate, min, max); entries without a revalidate get max. */
export function entryTtlMs(
	revalidateSeconds: unknown,
	limits: Pick<NextjsCacheLimits, "minEntryTtlMs" | "maxEntryTtlMs">,
): number {
	if (
		typeof revalidateSeconds !== "number" ||
		!Number.isFinite(revalidateSeconds) ||
		revalidateSeconds <= 0
	) {
		return limits.maxEntryTtlMs;
	}
	return Math.min(
		limits.maxEntryTtlMs,
		Math.max(limits.minEntryTtlMs, Math.round(revalidateSeconds * 2000)),
	);
}

const projectPrefix = (projectId: string) => `isr:{${projectId}}`;

export const GLOBAL_BYTES_KEY = "isr:global:bytes";
export const PROJECTS_KEY = "isr:global:projects";

export interface ProjectAccountingKeys {
	/** Hash: tracked key → accounted bytes. */
	sizes: string;
	/** Sorted set of entry keys by expiry (ms). */
	entryIndex: string;
	/** Sorted set of tag record keys by expiry (ms). */
	tagIndex: string;
	/** Counter of the project's accounted bytes. */
	bytes: string;
}

export function projectAccountingKeys(
	projectId: string,
): ProjectAccountingKeys {
	const prefix = projectPrefix(projectId);
	return {
		sizes: `${prefix}:sizes`,
		entryIndex: `${prefix}:entries`,
		tagIndex: `${prefix}:tags`,
		bytes: `${prefix}:bytes`,
	};
}

export function entryKey(
	projectId: string,
	deploymentId: string,
	cacheType: string,
	keyHash: string,
): string {
	return `${projectPrefix(projectId)}:e:${deploymentId}:${cacheType}:${keyHash}`;
}

export function tagKey(projectId: string, tag: string): string {
	return `${projectPrefix(projectId)}:t:${tag}`;
}

export function lockKey(
	projectId: string,
	deploymentId: string,
	urlHash: string,
): string {
	return `${projectPrefix(projectId)}:l:${deploymentId}:${urlHash}`;
}

export function lockWindowKey(projectId: string): string {
	return `${projectPrefix(projectId)}:lock-window`;
}

// Shared helpers. `now` is Redis server time so index scores and PX expiry
// use one clock. A counter is only decremented while it exists, so a missing
// counter is never recreated with a negative value.
const LUA_HELPERS = `
local function server_now()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local function decr_if_present(key, amount)
  if amount > 0 and redis.call('EXISTS', key) == 1 then
    redis.call('DECRBY', key, amount)
  end
end
local function untrack(sizes, index, bytes, global, member)
  local size = tonumber(redis.call('HGET', sizes, member) or '0') or 0
  redis.call('HDEL', sizes, member)
  redis.call('ZREM', index, member)
  redis.call('DEL', member)
  decr_if_present(bytes, size)
  decr_if_present(global, size)
  return size
end
local function purge(sizes, index, bytes, global, now, limit)
  if limit <= 0 then return 0 end
  local expired = redis.call('ZRANGEBYSCORE', index, '-inf', now, 'LIMIT', 0, limit)
  for _, member in ipairs(expired) do
    untrack(sizes, index, bytes, global, member)
  end
  return #expired
end
local function project_bytes(sizes, bytes)
  local raw = redis.call('GET', bytes)
  if raw then return tonumber(raw) end
  if redis.call('HLEN', sizes) > 0 then return nil end
  return 0
end
local function evict_entries(sizes, entries, bytes, global, protected, needed, quota, limit)
  local evicted = 0
  local current = project_bytes(sizes, bytes) or 0
  while current + needed > quota and evicted < limit do
    local victims = redis.call('ZRANGE', entries, 0, 1)
    local victim = victims[1]
    if victim == protected then victim = victims[2] end
    if not victim then break end
    untrack(sizes, entries, bytes, global, victim)
    evicted = evicted + 1
    current = project_bytes(sizes, bytes) or 0
  end
  return evicted
end
`;

/**
 * KEYS: entry, sizes, entryIndex, tagIndex, bytes, global, projects
 * ARGV: value, ttlMs, maxEntryBytes, quota, ceiling, overhead, purgeLimit,
 *       evictLimit, projectId
 * Returns {outcome, reason, accountedBytes, evicted, projectBytes}.
 */
export const SET_ENTRY_SCRIPT = `${LUA_HELPERS}
local value = ARGV[1]
local ttl = tonumber(ARGV[2])
local max_entry = tonumber(ARGV[3])
local quota = tonumber(ARGV[4])
local ceiling = tonumber(ARGV[5])
local size = #value + tonumber(ARGV[6])
if #value > max_entry then
  return {'rejected', 'size', size, 0, -1}
end
if not redis.call('GET', KEYS[6]) then
  return {'rejected', 'ceiling', size, 0, -1}
end
local now = server_now()
purge(KEYS[2], KEYS[3], KEYS[5], KEYS[6], now, tonumber(ARGV[7]))
purge(KEYS[2], KEYS[4], KEYS[5], KEYS[6], now, tonumber(ARGV[7]))
if project_bytes(KEYS[2], KEYS[5]) == nil then
  return {'rejected', 'quota', size, 0, -1}
end
local old = tonumber(redis.call('HGET', KEYS[2], KEYS[1]) or '0') or 0
local delta = size - old
local evicted = evict_entries(KEYS[2], KEYS[3], KEYS[5], KEYS[6], KEYS[1], delta, quota, tonumber(ARGV[8]))
local bytes = project_bytes(KEYS[2], KEYS[5]) or 0
if bytes + delta > quota then
  return {'rejected', 'quota', size, evicted, bytes}
end
local global = tonumber(redis.call('GET', KEYS[6]) or '0') or 0
if global + delta > ceiling then
  return {'rejected', 'ceiling', size, evicted, bytes}
end
redis.call('SET', KEYS[1], value, 'PX', ttl)
redis.call('HSET', KEYS[2], KEYS[1], size)
redis.call('ZADD', KEYS[3], now + ttl, KEYS[1])
redis.call('INCRBY', KEYS[5], delta)
redis.call('INCRBY', KEYS[6], delta)
redis.call('SADD', KEYS[7], ARGV[9])
return {'stored', '', size, evicted, bytes + delta}
`;

/**
 * KEYS: sizes, entryIndex, tagIndex, bytes, global, projects, tag keys…
 * ARGV: projectId, ttlMs, quota, ceiling, overhead, maxTags, maxTagBytes,
 *       purgeLimit, evictLimit, then per tag: name, record
 * All tags are written or none is. Node checks the tag length in characters;
 * the script re-checks the UTF-8 bound (4 bytes per character).
 */
export const REVALIDATE_TAGS_SCRIPT = `${LUA_HELPERS}
local ttl = tonumber(ARGV[2])
local quota = tonumber(ARGV[3])
local ceiling = tonumber(ARGV[4])
local overhead = tonumber(ARGV[5])
local max_tags = tonumber(ARGV[6])
local max_tag_bytes = tonumber(ARGV[7])
local count = #KEYS - 6
for i = 1, count do
  if #ARGV[9 + (i - 1) * 2 + 1] > max_tag_bytes then
    return {'rejected', 'tag_length', 0, 0, -1}
  end
end
if not redis.call('GET', KEYS[5]) then
  return {'rejected', 'ceiling', 0, 0, -1}
end
local now = server_now()
purge(KEYS[1], KEYS[2], KEYS[4], KEYS[5], now, tonumber(ARGV[8]))
purge(KEYS[1], KEYS[3], KEYS[4], KEYS[5], now, tonumber(ARGV[8]))
if project_bytes(KEYS[1], KEYS[4]) == nil then
  return {'rejected', 'quota', 0, 0, -1}
end
local delta = 0
local added = 0
local sizes = {}
for i = 1, count do
  local key = KEYS[6 + i]
  local size = #ARGV[9 + (i - 1) * 2 + 2] + overhead
  sizes[i] = size
  local old = redis.call('HGET', KEYS[1], key)
  if old then
    delta = delta + size - (tonumber(old) or 0)
  else
    delta = delta + size
    added = added + 1
  end
end
if redis.call('ZCARD', KEYS[3]) + added > max_tags then
  return {'rejected', 'tag_count', delta, 0, -1}
end
local evicted = evict_entries(KEYS[1], KEYS[2], KEYS[4], KEYS[5], '', delta, quota, tonumber(ARGV[9]))
local bytes = project_bytes(KEYS[1], KEYS[4]) or 0
if bytes + delta > quota then
  return {'rejected', 'quota', delta, evicted, bytes}
end
local global = tonumber(redis.call('GET', KEYS[5]) or '0') or 0
if global + delta > ceiling then
  return {'rejected', 'ceiling', delta, evicted, bytes}
end
for i = 1, count do
  local key = KEYS[6 + i]
  redis.call('SET', key, ARGV[9 + (i - 1) * 2 + 2], 'PX', ttl)
  redis.call('HSET', KEYS[1], key, sizes[i])
  redis.call('ZADD', KEYS[3], now + ttl, key)
end
redis.call('INCRBY', KEYS[4], delta)
redis.call('INCRBY', KEYS[5], delta)
redis.call('SADD', KEYS[6], ARGV[1])
return {'stored', '', delta, evicted, bytes + delta}
`;

/** KEYS: entry, sizes, entryIndex, bytes, global. Returns freed bytes. */
export const DELETE_ENTRY_SCRIPT = `${LUA_HELPERS}
return untrack(KEYS[2], KEYS[3], KEYS[4], KEYS[5], KEYS[1])
`;

/**
 * KEYS: lock, lockWindow. ARGV: ttlMs, maxLocksPerWindow, ownerToken.
 * Returns 'acquired', 'busy' or 'rejected'. The lock holds the owner's token,
 * so only that owner can release it early; the TTL frees it after a crash.
 */
export const LOCK_SCRIPT = `
local ttl = tonumber(ARGV[1])
local taken = redis.call('INCR', KEYS[2])
if redis.call('PTTL', KEYS[2]) < 0 then
  redis.call('PEXPIRE', KEYS[2], ttl)
end
if taken > tonumber(ARGV[2]) then
  return 'rejected'
end
if redis.call('SET', KEYS[1], ARGV[3], 'NX', 'PX', ttl) then
  return 'acquired'
end
return 'busy'
`;

/**
 * KEYS: lock. ARGV: ownerToken. Deletes the lock only while it still holds
 * the caller's token, so a holder whose lock expired and was taken over can
 * never release the new holder's. Returns 1 when released, else 0.
 */
export const UNLOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/**
 * One sweep step for a project. KEYS: sizes, entryIndex, tagIndex, bytes,
 * global, projects. ARGV: projectId, cursor, count, purgeLimit.
 * Purges expired members, drops members whose key is gone (evicted or
 * expired before their purge), recomputes a missing project counter, and
 * forgets a project with nothing tracked. Returns {cursor, removed}.
 */
export const SWEEP_PROJECT_SCRIPT = `${LUA_HELPERS}
local removed = 0
local now = server_now()
removed = removed + purge(KEYS[1], KEYS[2], KEYS[4], KEYS[5], now, tonumber(ARGV[4]))
removed = removed + purge(KEYS[1], KEYS[3], KEYS[4], KEYS[5], now, tonumber(ARGV[4]))
if ARGV[2] == '0' and not redis.call('GET', KEYS[4]) then
  local total = 0
  for _, size in ipairs(redis.call('HVALS', KEYS[1])) do
    total = total + (tonumber(size) or 0)
  end
  redis.call('SET', KEYS[4], total)
end
local scan = redis.call('HSCAN', KEYS[1], ARGV[2], 'COUNT', tonumber(ARGV[3]))
local fields = scan[2]
for i = 1, #fields, 2 do
  local member = fields[i]
  if redis.call('EXISTS', member) == 0 then
    local index = KEYS[2]
    if redis.call('ZSCORE', KEYS[3], member) then index = KEYS[3] end
    untrack(KEYS[1], index, KEYS[4], KEYS[5], member)
    removed = removed + 1
  end
end
if redis.call('HLEN', KEYS[1]) == 0 then
  redis.call('DEL', KEYS[1], KEYS[2], KEYS[3], KEYS[4])
  redis.call('SREM', KEYS[6], ARGV[1])
end
return {scan[1], removed}
`;

/**
 * KEYS: global, projects. Recomputes the global counter from the project
 * counters in one step, so writes racing the sweep cannot skew it.
 * Returns {bytes, projects}.
 */
export const RECOMPUTE_GLOBAL_SCRIPT = `
local total = 0
local projects = redis.call('SMEMBERS', KEYS[2])
for _, project in ipairs(projects) do
  total = total + (tonumber(redis.call('GET', 'isr:{' .. project .. '}:bytes') or '0') or 0)
end
redis.call('SET', KEYS[1], total)
return {total, #projects}
`;
