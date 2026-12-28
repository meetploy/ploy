// Limits, key layout and Lua scripts of the Next.js ISR cache.
//
// The cache shares one Redis instance with broker streams and queues, so every
// write is admitted by a Lua script that enforces, atomically: a maximum entry
// size, a per-project byte quota (entries, tag records and the stale marker),
// a per-project tag count, and a global ceiling for all ISR bytes shared
// fairly between the projects that use it. Entries, tag records, markers and
// locks always carry a TTL; the accounting keys never do, so `volatile-lru`
// cannot evict the counters admission depends on. See
// docs/plans/nextjs-isr.md, "M0 findings" d and the M1 review notes.
//
// Accounting follows real Redis memory: every write is charged the jemalloc
// size class of each string it stores (value, key name, hash field and sorted
// set member) plus a per-object constant for the robj, dict entries, expiry
// entry and skiplist node, calibrated against Redis 7.2 by the measured test
// in nextjs-cache.spec.ts.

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
	/** Logical Redis database holding every ISR key; never 0 (platform data). */
	redisDb: number;
	/** Per-command timeout of the ISR Redis client. */
	commandTimeoutMs: number;
	/** Bound on one route's whole Redis work. */
	operationTimeoutMs: number;
	/** Largest stored value, in bytes. */
	maxEntryBytes: number;
	/** Bytes one project may hold: entries, tag records and its marker. */
	projectQuotaBytes: number;
	/** Bytes all projects together may hold. */
	globalCeilingBytes: number;
	/**
	 * Charged per entry or tag record on top of the size classes of its
	 * strings: robj, main and expiry dict entries, hash and sorted-set entries.
	 */
	entryOverheadBytes: number;
	/** Charged once per deployment with entries (its index and registry). */
	deploymentOverheadBytes: number;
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
	/** Entries a write may evict from its own project to fit its quota. */
	evictLimit: number;
	/**
	 * Entries a write may trim from projects over their fair share to fit the
	 * global ceiling. The trim stops once the write fits, so this only caps
	 * how long one script may run.
	 */
	trimLimit: number;
	/**
	 * How long a refused write of a project within its fair share keeps the
	 * project counted in the fair share without holding entries. Each refused
	 * retry refreshes it.
	 */
	pendingTtlMs: number;
	/** Projects that can be pending at once (bounds the pending set). */
	maxPendingProjects: number;
	/** How long a positive scope check serves read actions. */
	scopeMemoMs: number;
	sweepIntervalMs: number;
	/** Idle time after which a superseded deployment's entries are dropped. */
	deploymentIdleMs: number;
	/** Consecutive Redis failures that open the circuit breaker. */
	circuitFailureThreshold: number;
	/** How long an open breaker answers without touching Redis. */
	circuitOpenMs: number;
	/** Minimum age of the cached `INFO memory` sample before a new one. */
	memorySampleMs: number;
	/** Writes are refused while used_memory exceeds this share of maxmemory. */
	maxUsedMemoryRatio: number;
}

export const DEFAULT_NEXTJS_CACHE_LIMITS: NextjsCacheLimits = {
	redisDb: 1,
	commandTimeoutMs: 500,
	operationTimeoutMs: 1500,
	maxEntryBytes: MIB,
	projectQuotaBytes: 64 * MIB,
	globalCeilingBytes: 256 * MIB,
	entryOverheadBytes: 256,
	deploymentOverheadBytes: 1024,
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
	trimLimit: 256,
	pendingTtlMs: 30_000,
	maxPendingProjects: 1000,
	scopeMemoMs: 10_000,
	sweepIntervalMs: 5 * 60 * 1000,
	deploymentIdleMs: DAY_MS,
	circuitFailureThreshold: 5,
	circuitOpenMs: 30_000,
	memorySampleMs: 10_000,
	maxUsedMemoryRatio: 0.7,
};

type IntegerLimit = Exclude<keyof NextjsCacheLimits, "maxUsedMemoryRatio">;

const LIMIT_ENV: Record<IntegerLimit, string> = {
	redisDb: "NEXTJS_CACHE_REDIS_DB",
	commandTimeoutMs: "NEXTJS_CACHE_COMMAND_TIMEOUT_MS",
	operationTimeoutMs: "NEXTJS_CACHE_OPERATION_TIMEOUT_MS",
	maxEntryBytes: "NEXTJS_CACHE_MAX_ENTRY_BYTES",
	projectQuotaBytes: "NEXTJS_CACHE_PROJECT_QUOTA_BYTES",
	globalCeilingBytes: "NEXTJS_CACHE_GLOBAL_CEILING_BYTES",
	entryOverheadBytes: "NEXTJS_CACHE_ENTRY_OVERHEAD_BYTES",
	deploymentOverheadBytes: "NEXTJS_CACHE_DEPLOYMENT_OVERHEAD_BYTES",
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
	trimLimit: "NEXTJS_CACHE_TRIM_LIMIT",
	pendingTtlMs: "NEXTJS_CACHE_PENDING_TTL_MS",
	maxPendingProjects: "NEXTJS_CACHE_MAX_PENDING_PROJECTS",
	scopeMemoMs: "NEXTJS_CACHE_SCOPE_MEMO_MS",
	sweepIntervalMs: "NEXTJS_CACHE_SWEEP_INTERVAL_MS",
	deploymentIdleMs: "NEXTJS_CACHE_DEPLOYMENT_IDLE_MS",
	circuitFailureThreshold: "NEXTJS_CACHE_CIRCUIT_FAILURE_THRESHOLD",
	circuitOpenMs: "NEXTJS_CACHE_CIRCUIT_OPEN_MS",
	memorySampleMs: "NEXTJS_CACHE_MEMORY_SAMPLE_MS",
};

const MAX_USED_MEMORY_RATIO_ENV = "NEXTJS_CACHE_MAX_USED_MEMORY_RATIO";

/**
 * Limits from `NEXTJS_CACHE_*` overrides. A missing or malformed value keeps
 * its default, so a typo never lifts a limit. Every TTL stays positive.
 * `NEXTJS_CACHE_REDIS_DB=0` is kept as given so that
 * {@link nextjsCacheConfigError} can refuse it.
 */
export function resolveNextjsCacheLimits(
	env: Record<string, string | undefined> = process.env,
): NextjsCacheLimits {
	const limits = { ...DEFAULT_NEXTJS_CACHE_LIMITS };
	for (const field of Object.keys(LIMIT_ENV) as IntegerLimit[]) {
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
	const rawRatio = env[MAX_USED_MEMORY_RATIO_ENV]?.trim();
	const ratio = Number(rawRatio);
	if (rawRatio && Number.isFinite(ratio) && ratio > 0 && ratio <= 1) {
		limits.maxUsedMemoryRatio = ratio;
	}
	if (limits.minEntryTtlMs > limits.maxEntryTtlMs) {
		limits.minEntryTtlMs = limits.maxEntryTtlMs;
	}
	return limits;
}

/**
 * Whether an off-switch value (`NEXTJS_CACHE_DISABLED` or the switch file)
 * means "disabled": only `true` or `1`, case and whitespace ignored.
 */
export function parseNextjsCacheDisabled(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized === "true" || normalized === "1";
}

/**
 * `NEXTJS_CACHE_DISABLED=true` (or `1`): the off switch's startup default,
 * used until the switch file says otherwise (see `nextjs-cache-switch.ts`).
 */
export function nextjsCacheDisabled(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return parseNextjsCacheDisabled(env.NEXTJS_CACHE_DISABLED);
}

/**
 * A configuration the cache must not start with, or undefined. DB 0 holds the
 * platform's streams and queues, so the cache refuses it rather than mixing
 * its keys (and an emergency FLUSHDB) with them.
 */
export function nextjsCacheConfigError(
	limits: Pick<NextjsCacheLimits, "redisDb">,
): string | undefined {
	if (limits.redisDb === 0) {
		return "NEXTJS_CACHE_REDIS_DB=0 is the platform database; the Next.js ISR cache needs its own logical database (default 1)";
	}
	return undefined;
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

// Key layout. Every per-project key shares the `isr:{<projectId>}` prefix
// (one hash slot). Entries and tag records are named by a short hash so a key
// name costs ~40 bytes however long the cache key or tag is; the same short
// member names the key in the sizes hash and in its sorted set:
//
//   isr:{p}:e:<h>       entry value, h = hash(deployment, cacheType, key), TTL
//   isr:{p}:t:<h>       tag record, h = hash(tag), TTL
//   isr:{p}:s           project staleBefore marker (ms), TTL
//   isr:{p}:l:<h>       revalidation lock, TTL
//   isr:{p}:lock-window lock rate counter, TTL
//   isr:{p}:sizes       hash: member → charged bytes ("e:…", "t:…", "s", "d:<dep>")
//   isr:{p}:x:<dep>     sorted set: a deployment's entry members by expiry
//   isr:{p}:deps        sorted set: deployments by last write (ms)
//   isr:{p}:tags        sorted set: tag members by expiry
//   isr:{p}:bytes       the project's charged bytes
//   isr:global:bytes    all charged bytes
//   isr:global:projects set of project ids with tracked keys
//   isr:global:pending  sorted set: projects refused within their fair share,
//                       by registration expiry (ms), at most maxPendingProjects
//   isr:global:stale    platform-wide staleBefore marker (ms), TTL

const projectPrefix = (projectId: string) => `isr:{${projectId}}`;

export const GLOBAL_BYTES_KEY = "isr:global:bytes";
export const PROJECTS_KEY = "isr:global:projects";
export const PENDING_KEY = "isr:global:pending";
export const GLOBAL_STALE_KEY = "isr:global:stale";

function shortHash(...parts: string[]): string {
	return createHash("sha256")
		.update(parts.join("\n"))
		.digest("base64url")
		.slice(0, 22);
}

export interface ProjectAccountingKeys {
	/** Hash: tracked member → charged bytes. */
	sizes: string;
	/** Sorted set of deployments by last write (ms). */
	deployments: string;
	/** Sorted set of tag members by expiry (ms). */
	tagIndex: string;
	/** Counter of the project's charged bytes. */
	bytes: string;
}

export function projectAccountingKeys(
	projectId: string,
): ProjectAccountingKeys {
	const prefix = projectPrefix(projectId);
	return {
		sizes: `${prefix}:sizes`,
		deployments: `${prefix}:deps`,
		tagIndex: `${prefix}:tags`,
		bytes: `${prefix}:bytes`,
	};
}

/** Sorted set of one deployment's entry members by expiry (ms). */
export function deploymentIndexKey(
	projectId: string,
	deploymentId: string,
): string {
	return `${projectPrefix(projectId)}:x:${deploymentId}`;
}

export function entryMember(
	deploymentId: string,
	cacheType: string,
	key: string,
): string {
	return `e:${shortHash(deploymentId, cacheType, key)}`;
}

export function tagMember(tag: string): string {
	return `t:${shortHash(tag)}`;
}

/** The Redis key a tracked member names. */
export function memberKey(projectId: string, member: string): string {
	return `${projectPrefix(projectId)}:${member}`;
}

export function entryKey(
	projectId: string,
	deploymentId: string,
	cacheType: string,
	key: string,
): string {
	return memberKey(projectId, entryMember(deploymentId, cacheType, key));
}

export function tagKey(projectId: string, tag: string): string {
	return memberKey(projectId, tagMember(tag));
}

export function staleKey(projectId: string): string {
	return `${projectPrefix(projectId)}:s`;
}

export function lockKey(
	projectId: string,
	deploymentId: string,
	url: string,
): string {
	return `${projectPrefix(projectId)}:l:${shortHash(deploymentId, url)}`;
}

export function lockWindowKey(projectId: string): string {
	return `${projectPrefix(projectId)}:lock-window`;
}

// Server time and what a stored string costs. `now` is Redis server time so
// index scores and expiry share one clock.
export const LUA_MEMORY_HELPERS = `
local function server_now()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
-- jemalloc size class of an n-byte allocation (4 classes per doubling).
local function alloc(n)
  if n <= 8 then return 8 end
  if n <= 128 then return math.ceil(n / 16) * 16 end
  local p = 256
  while p < n do p = p * 2 end
  local step = p / 8
  return math.ceil(n / step) * step
end
-- An sds string of n bytes: header, bytes and the terminating NUL. Large
-- (page-backed) allocations also get 1/32 for extent slack, which Redis 8
-- reports in used_memory (up to 1.6% measured) beyond the size class.
local function sds(n)
  local header = 3
  if n >= 65536 then header = 9 elseif n >= 256 then header = 5 end
  local size = alloc(n + header + 1)
  if n > 16384 then size = size + math.ceil(n / 32) end
  return size
end
-- Bytes a stored string adds: value, key name, and the member naming it in
-- the sizes hash and in its sorted set, plus the per-object constant.
local function charge(value_len, key_len, member_len, overhead)
  return sds(value_len) + sds(key_len) + 2 * sds(member_len) + overhead
end
`;

// Shared helpers. Every script that uses them takes KEYS[1] = global byte
// counter and KEYS[2] = project set; per-project keys are derived from the
// project id (all in its hash slot; the platform Redis is not clustered).
// A counter is only decremented while it exists, so a missing counter is never
// recreated with a negative value.
const LUA_HELPERS = `${LUA_MEMORY_HELPERS}
local GLOBAL = KEYS[1]
local PROJECTS = KEYS[2]
local PENDING = '${PENDING_KEY}'
local function decr_if_present(key, amount)
  if amount ~= 0 and redis.call('EXISTS', key) == 1 then
    redis.call('DECRBY', key, amount)
  end
end
local function project(id)
  local prefix = 'isr:{' .. id .. '}'
  return {
    id = id,
    prefix = prefix,
    sizes = prefix .. ':sizes',
    bytes = prefix .. ':bytes',
    deps = prefix .. ':deps',
    tags = prefix .. ':tags',
    stale = prefix .. ':s',
  }
end
local function dep_index(p, dep)
  return p.prefix .. ':x:' .. dep
end
-- nil when the counter is missing while members are tracked.
local function project_bytes(p)
  local raw = redis.call('GET', p.bytes)
  if raw then return tonumber(raw) end
  if redis.call('HLEN', p.sizes) > 0 then return nil end
  return 0
end
local function forget_size(p, field)
  local size = tonumber(redis.call('HGET', p.sizes, field) or '0') or 0
  redis.call('HDEL', p.sizes, field)
  decr_if_present(p.bytes, size)
  decr_if_present(GLOBAL, size)
  -- A project with nothing tracked leaves PROJECTS at once.
  if redis.call('HLEN', p.sizes) == 0 then
    redis.call('DEL', p.tags, p.deps, p.bytes)
    redis.call('SREM', PROJECTS, p.id)
  end
  return size
end
local function untrack(p, index, member)
  redis.call('ZREM', index, member)
  redis.call('DEL', p.prefix .. ':' .. member)
  return forget_size(p, member)
end
local function drop_dep_if_empty(p, dep)
  if redis.call('ZCARD', dep_index(p, dep)) == 0 then
    redis.call('ZREM', p.deps, dep)
    forget_size(p, 'd:' .. dep)
    return true
  end
  return false
end
-- Expired members of the 16 oldest-written deployments, then expired tags.
local function purge(p, now, limit)
  local removed = 0
  if limit <= 0 then return 0 end
  for _, dep in ipairs(redis.call('ZRANGE', p.deps, 0, 15)) do
    if removed >= limit then break end
    local index = dep_index(p, dep)
    for _, member in ipairs(redis.call('ZRANGEBYSCORE', index, '-inf', now, 'LIMIT', 0, limit - removed)) do
      untrack(p, index, member)
      removed = removed + 1
    end
    drop_dep_if_empty(p, dep)
  end
  if removed < limit then
    for _, member in ipairs(redis.call('ZRANGEBYSCORE', p.tags, '-inf', now, 'LIMIT', 0, limit - removed)) do
      untrack(p, p.tags, member)
      removed = removed + 1
    end
  end
  return removed
end
-- Evicts one entry of the oldest-written deployment other than skip_dep,
-- soonest expiry first. Tag records and the marker are never evicted.
local function evict_one(p, skip_dep)
  for _, dep in ipairs(redis.call('ZRANGE', p.deps, 0, -1)) do
    if dep ~= skip_dep then
      local index = dep_index(p, dep)
      local victim = redis.call('ZRANGE', index, 0, 0)[1]
      if victim then
        untrack(p, index, victim)
        drop_dep_if_empty(p, dep)
        return true
      end
      drop_dep_if_empty(p, dep)
    end
  end
  return false
end
-- Makes room in the writer's own quota: other deployments' entries first
-- (oldest-written deployment first, then by expiry), then the writer's own
-- deployment by expiry, never the protected member.
local function evict_own(p, dep, protected, needed, quota, limit)
  local evicted = 0
  local current = project_bytes(p) or 0
  while current + needed > quota and evicted < limit do
    if not evict_one(p, dep) then
      local index = dep_index(p, dep)
      local victims = redis.call('ZRANGE', index, 0, 1)
      local victim = victims[1]
      if victim == protected then victim = victims[2] end
      if not victim then break end
      untrack(p, index, victim)
    end
    evicted = evicted + 1
    current = project_bytes(p) or 0
  end
  return evicted
end
-- The projects the fair share divides the ceiling between: members of
-- PROJECTS whose deployment registry key isr:{p}:deps exists, projects with
-- a fresh pending registration, and the writer. The registry key can outlive
-- the project's last entry, so such a project still counts: an entry that
-- expires by TTL or that Redis evicts at maxmemory runs no script. A write
-- purges up to 32 expired members (the purge limit). For the member of an
-- evicted entry, a write's purge skips it until its original expiry;
-- delete, eviction, rollover or the sweep remove it sooner. A project
-- holding only tag records or its stale marker, or nothing, does not count.
-- PENDING is a sorted set of project ids scored by expiry (ms); it holds
-- at most maxPendingProjects members, so pruning it here is bounded.
local function active_projects(p, now, members)
  redis.call('ZREMRANGEBYSCORE', PENDING, '-inf', now)
  local counted = {}
  local active = 0
  for _, id in ipairs(members) do
    if redis.call('EXISTS', 'isr:{' .. id .. '}:deps') == 1 then
      counted[id] = true
      active = active + 1
    end
  end
  for _, id in ipairs(redis.call('ZRANGE', PENDING, 0, -1)) do
    if not counted[id] then
      counted[id] = true
      active = active + 1
    end
  end
  if not counted[p.id] then active = active + 1 end
  return active
end
-- Registers (or refreshes) the writer as pending for ttl ms, unless ttl is 0
-- or the pending set is full.
local function register_pending(p, now, ttl, cap)
  if ttl <= 0 then return end
  if redis.call('ZSCORE', PENDING, p.id) or redis.call('ZCARD', PENDING) < cap then
    redis.call('ZADD', PENDING, now + ttl, p.id)
  end
end
-- Fits delta under the global ceiling. The fair share is the ceiling divided
-- by the active projects (active_projects above).
--
-- Near the ceiling, once the write would bring the charged bytes above
-- ceiling - headroom, a writer that would end over its fair share is refused
-- even when the write fits. For entries, headroom is the most one entry write
-- can add, so a project over its share can never take the room another
-- project's entry needs.
--
-- An entry write within the writer's share that still does not fit after the
-- trim below registers the writer in PENDING for pending_ttl (each refused
-- retry refreshes it), so it counts while it holds nothing yet. From then on
-- every other project divides the ceiling by one more, so projects that were
-- within a share that left the writer out are now over it and are refused
-- near the ceiling. A stored write removes the registration; it then counts
-- by holding entries. A project whose last tracked member is deleted,
-- evicted or purged leaves PROJECTS in that script (forget_size), so a
-- project that deleted its entries and gave up holds a share for at most
-- pending_ttl (30 s), not until a sweep. An entry that expires by TTL, or
-- that Redis evicts at maxmemory, runs no script: its project keeps its
-- share until its next writes purge the expired members (up to 32 each) or
-- the next sweep removes them; that sweep starts at most 5 minutes after the
-- previous one finished (sweeps never overlap). Tag writes pass pending_ttl
-- 0: a refused one marks the project stale instead, which does not make it
-- count.
--
-- The writer trims projects over their share, largest first. A victim
-- loses one entry at a time while it is still over the share, so it ends
-- within one entry of it. The trim evicts until the write fits, capped at
-- 'budget' entries because Redis runs the script atomically; a write the cap
-- stops is refused. The trimmed projects cannot take back what it freed with
-- entry writes: they end over the share or within one entry of it, an entry
-- write that leaves its writer over the share is refused above
-- ceiling - headroom, and the retry needs no more than headroom. Two other
-- writes can take that room: entry writes of projects within their own
-- share, which are entitled to it, and tag writes and mark_stale of any
-- project, which get no headroom because refusing them marks the whole
-- project stale. Those are bounded per project by maxTags tag records of at
-- most 512 charged bytes each (98-byte record, 36-character project id) and
-- one 352-byte marker, so the retry bound grows by that much per over-share
-- project (see docs/plans/nextjs-isr.md, "Fair share at the ceiling").
local function make_room(p, writer_bytes, delta, ceiling, headroom, budget, now, pending_ttl, pending_cap)
  local total = tonumber(redis.call('GET', GLOBAL) or '0') or 0
  if total + delta <= ceiling and (delta <= 0 or total + delta <= ceiling - headroom) then
    return true, 0
  end
  local members = redis.call('SMEMBERS', PROJECTS)
  local fair = math.floor(ceiling / active_projects(p, now, members))
  if writer_bytes + delta > fair then return false, 0 end
  if total + delta <= ceiling then return true, 0 end
  local over = {}
  for _, id in ipairs(members) do
    if id ~= p.id then
      local bytes = tonumber(redis.call('GET', 'isr:{' .. id .. '}:bytes') or '0') or 0
      if bytes > fair then table.insert(over, { id, bytes }) end
    end
  end
  table.sort(over, function(a, b) return a[2] > b[2] end)
  local evicted = 0
  for _, item in ipairs(over) do
    local victim = project(item[1])
    while total + delta > ceiling and evicted < budget and (project_bytes(victim) or 0) > fair do
      if not evict_one(victim, nil) then break end
      evicted = evicted + 1
      total = tonumber(redis.call('GET', GLOBAL) or '0') or 0
    end
    if total + delta <= ceiling or evicted >= budget then break end
  end
  local fits = total + delta <= ceiling
  if not fits then register_pending(p, now, pending_ttl, pending_cap) end
  return fits, evicted
end
-- Raises the project's staleBefore marker to at least 'at'. Constant size,
-- charged once, and never refused: it is what keeps a lost tag write from
-- leaving entries fresh.
local function mark_stale(p, at, ttl, overhead)
  local current = tonumber(redis.call('GET', p.stale) or '0') or 0
  if current > at then at = current end
  local counted = project_bytes(p)
  redis.call('SET', p.stale, at, 'PX', ttl)
  if not redis.call('HGET', p.sizes, 's') then
    local cost = charge(16, #p.stale, 1, overhead)
    redis.call('HSET', p.sizes, 's', cost)
    if counted ~= nil then redis.call('INCRBY', p.bytes, cost) end
    if redis.call('EXISTS', GLOBAL) == 1 then redis.call('INCRBY', GLOBAL, cost) end
    redis.call('SADD', PROJECTS, p.id)
  end
  return at
end
`;

/**
 * KEYS: global, projects, entry
 * ARGV: projectId, deploymentId, member, value, ttlMs, maxEntryBytes, quota,
 *       ceiling, overhead, deploymentOverhead, purgeLimit, evictLimit,
 *       trimLimit, pendingTtlMs, maxPendingProjects
 * Returns {outcome, reason, chargedBytes, evicted, projectBytes}.
 */
export const SET_ENTRY_SCRIPT = `${LUA_HELPERS}
local p = project(ARGV[1])
local dep = ARGV[2]
local member = ARGV[3]
local value = ARGV[4]
local ttl = tonumber(ARGV[5])
local quota = tonumber(ARGV[7])
local ceiling = tonumber(ARGV[8])
local overhead = tonumber(ARGV[9])
local limit = tonumber(ARGV[12])
local size = charge(#value, #KEYS[3], #member, overhead)
if #value > tonumber(ARGV[6]) then
  return {'rejected', 'size', size, 0, -1}
end
if not redis.call('GET', GLOBAL) then
  return {'rejected', 'ceiling', size, 0, -1}
end
local now = server_now()
purge(p, now, tonumber(ARGV[11]))
if project_bytes(p) == nil then
  return {'rejected', 'quota', size, 0, -1}
end
local dep_cost = 0
if not redis.call('ZSCORE', p.deps, dep) then
  dep_cost = tonumber(ARGV[10]) + sds(#dep_index(p, dep)) + 2 * sds(#dep + 2)
end
local old = tonumber(redis.call('HGET', p.sizes, member) or '0') or 0
local delta = size - old + dep_cost
local evicted = evict_own(p, dep, member, delta, quota, limit)
local bytes = project_bytes(p) or 0
if bytes + delta > quota then
  return {'rejected', 'quota', size, evicted, bytes}
end
-- The most one entry write can be charged: the largest value, a key, member
-- and deployment name of 256 bytes each (the broker's are shorter) and a
-- first write to its deployment.
local headroom = charge(tonumber(ARGV[6]), 256, 256, overhead) + tonumber(ARGV[10]) + 3 * sds(256)
local fits, trimmed = make_room(p, bytes, delta, ceiling, headroom, tonumber(ARGV[13]), now, tonumber(ARGV[14]), tonumber(ARGV[15]))
if not fits then
  return {'rejected', 'ceiling', size, evicted + trimmed, bytes}
end
redis.call('SET', KEYS[3], value, 'PX', ttl)
redis.call('HSET', p.sizes, member, size)
redis.call('ZADD', dep_index(p, dep), now + ttl, member)
redis.call('ZADD', p.deps, now, dep)
if dep_cost > 0 then
  redis.call('HSET', p.sizes, 'd:' .. dep, dep_cost)
end
redis.call('INCRBY', p.bytes, delta)
redis.call('INCRBY', GLOBAL, delta)
redis.call('SADD', PROJECTS, p.id)
redis.call('ZREM', PENDING, p.id)
return {'stored', '', size, evicted + trimmed, bytes + delta}
`;

/**
 * KEYS: global, projects, tag keys…
 * ARGV: projectId, deploymentId, ttlMs, quota, ceiling, overhead, maxTags,
 *       purgeLimit, evictLimit, nowMs, markerTtlMs, trimLimit, then per tag:
 *       member, record
 * All tags are written or none is. A write that cannot be stored (tag count,
 * quota, ceiling, missing counter) raises the project's staleBefore marker to
 * nowMs instead and answers 'degraded', so no invalidation is ever lost.
 * Tag writes get no near-ceiling headroom: refusing one marks the whole
 * project stale, and tag records are small and capped per project.
 */
export const REVALIDATE_TAGS_SCRIPT = `${LUA_HELPERS}
local p = project(ARGV[1])
local dep = ARGV[2]
local ttl = tonumber(ARGV[3])
local quota = tonumber(ARGV[4])
local ceiling = tonumber(ARGV[5])
local overhead = tonumber(ARGV[6])
local limit = tonumber(ARGV[9])
local at = tonumber(ARGV[10])
local marker_ttl = tonumber(ARGV[11])
local count = #KEYS - 2
local function degrade(reason, delta, evicted)
  mark_stale(p, at, marker_ttl, overhead)
  return {'degraded', reason, delta, evicted, -1}
end
if not redis.call('GET', GLOBAL) then
  return degrade('ceiling', 0, 0)
end
local now = server_now()
purge(p, now, tonumber(ARGV[8]))
if project_bytes(p) == nil then
  return degrade('quota', 0, 0)
end
local delta = 0
local added = 0
local sizes = {}
for i = 1, count do
  local member = ARGV[12 + (i - 1) * 2 + 1]
  local size = charge(#ARGV[12 + (i - 1) * 2 + 2], #KEYS[2 + i], #member, overhead)
  sizes[i] = size
  local old = redis.call('HGET', p.sizes, member)
  if old then
    delta = delta + size - (tonumber(old) or 0)
  else
    delta = delta + size
    added = added + 1
  end
end
if redis.call('ZCARD', p.tags) + added > tonumber(ARGV[7]) then
  return degrade('tag_count', delta, 0)
end
local evicted = evict_own(p, dep, '', delta, quota, limit)
drop_dep_if_empty(p, dep)
local bytes = project_bytes(p) or 0
if bytes + delta > quota then
  return degrade('quota', delta, evicted)
end
local fits, trimmed = make_room(p, bytes, delta, ceiling, 0, tonumber(ARGV[12]), now, 0, 0)
if not fits then
  return degrade('ceiling', delta, evicted + trimmed)
end
for i = 1, count do
  local member = ARGV[12 + (i - 1) * 2 + 1]
  redis.call('SET', KEYS[2 + i], ARGV[12 + (i - 1) * 2 + 2], 'PX', ttl)
  redis.call('HSET', p.sizes, member, sizes[i])
  redis.call('ZADD', p.tags, now + ttl, member)
end
redis.call('INCRBY', p.bytes, delta)
redis.call('INCRBY', GLOBAL, delta)
redis.call('SADD', PROJECTS, p.id)
return {'stored', '', delta, evicted + trimmed, bytes + delta}
`;

/**
 * KEYS: global, projects. ARGV: projectId, atMs, markerTtlMs, overhead.
 * Raises the project's staleBefore marker; returns the marker.
 */
export const MARK_PROJECT_STALE_SCRIPT = `${LUA_HELPERS}
return mark_stale(project(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]))
`;

/**
 * KEYS: global stale marker. ARGV: atMs ('' for Redis TIME), ttlMs. Raises
 * the platform-wide staleBefore marker (set when ISR is re-enabled after an
 * off switch). Returns the marker.
 */
export const MARK_GLOBAL_STALE_SCRIPT = `
local at = tonumber(ARGV[1])
if not at then
  local t = redis.call('TIME')
  at = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local current = tonumber(redis.call('GET', KEYS[1]) or '0') or 0
if current > at then at = current end
redis.call('SET', KEYS[1], at, 'PX', tonumber(ARGV[2]))
return at
`;

/**
 * KEYS: global, projects, entry. ARGV: projectId, deploymentId, member.
 * Returns freed bytes.
 */
export const DELETE_ENTRY_SCRIPT = `${LUA_HELPERS}
local p = project(ARGV[1])
local freed = untrack(p, dep_index(p, ARGV[2]), ARGV[3])
drop_dep_if_empty(p, ARGV[2])
return freed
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
 * One sweep step for a project. KEYS: global, projects. ARGV: projectId,
 * cursor, count, purgeLimit. Purges expired members, drops members whose key
 * is gone (evicted or expired before their purge) and empty deployments,
 * recomputes a missing project counter, and forgets a project with nothing
 * tracked. Returns {cursor, removed}.
 */
export const SWEEP_PROJECT_SCRIPT = `${LUA_HELPERS}
local p = project(ARGV[1])
local removed = purge(p, server_now(), tonumber(ARGV[4]))
if ARGV[2] == '0' and not redis.call('GET', p.bytes) then
  local total = 0
  for _, size in ipairs(redis.call('HVALS', p.sizes)) do
    total = total + (tonumber(size) or 0)
  end
  redis.call('SET', p.bytes, total)
end
local scan = redis.call('HSCAN', p.sizes, ARGV[2], 'COUNT', tonumber(ARGV[3]))
local fields = scan[2]
for i = 1, #fields, 2 do
  local field = fields[i]
  local kind = string.sub(field, 1, 2)
  if kind == 'd:' then
    local dep = string.sub(field, 3)
    if not redis.call('ZSCORE', p.deps, dep) then
      forget_size(p, field)
      removed = removed + 1
    elseif drop_dep_if_empty(p, dep) then
      removed = removed + 1
    end
  elseif redis.call('EXISTS', p.prefix .. ':' .. field) == 0 then
    if kind == 't:' then
      untrack(p, p.tags, field)
    elseif kind == 'e:' then
      for _, dep in ipairs(redis.call('ZRANGE', p.deps, 0, -1)) do
        if redis.call('ZREM', dep_index(p, dep), field) == 1 then
          drop_dep_if_empty(p, dep)
          break
        end
      end
      forget_size(p, field)
    else
      forget_size(p, field)
    end
    removed = removed + 1
  end
end
if redis.call('HLEN', p.sizes) == 0 then
  redis.call('DEL', p.sizes, p.tags, p.deps, p.bytes)
  redis.call('SREM', PROJECTS, p.id)
end
return {scan[1], removed}
`;

/**
 * Rollover step. KEYS: global, projects. ARGV: projectId, idleMs, limit.
 * Drops up to `limit` entries of deployments that a more recently written
 * deployment of the same project superseded and that wrote nothing for
 * idleMs. Returns the number of entries dropped.
 */
export const ROLLOVER_SCRIPT = `${LUA_HELPERS}
local p = project(ARGV[1])
local idle = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local deps = redis.call('ZRANGE', p.deps, 0, -1, 'WITHSCORES')
local count = #deps / 2
if count < 2 then return 0 end
local newest = tonumber(deps[#deps])
local now = server_now()
local removed = 0
for i = 1, count - 1 do
  local dep = deps[2 * i - 1]
  local last = tonumber(deps[2 * i])
  if last < newest and now - last > idle then
    local index = dep_index(p, dep)
    while removed < limit do
      local victim = redis.call('ZRANGE', index, 0, 0)[1]
      if not victim then break end
      untrack(p, index, victim)
      removed = removed + 1
    end
    drop_dep_if_empty(p, dep)
  end
  if removed >= limit then break end
end
return removed
`;

/**
 * Deleted-project step. KEYS: global, projects. ARGV: projectId, limit.
 * Deletes up to `limit` of the project's entries and tag records; once none
 * is left, deletes its marker, lock window and accounting keys and forgets
 * it. Returns {removed, done}.
 */
export const PURGE_PROJECT_SCRIPT = `${LUA_HELPERS}
local p = project(ARGV[1])
local limit = tonumber(ARGV[2])
local removed = 0
for _, dep in ipairs(redis.call('ZRANGE', p.deps, 0, -1)) do
  local index = dep_index(p, dep)
  if limit - removed > 0 then
    for _, member in ipairs(redis.call('ZRANGE', index, 0, limit - removed - 1)) do
      untrack(p, index, member)
      removed = removed + 1
    end
  end
  drop_dep_if_empty(p, dep)
  if removed >= limit then return {removed, 0} end
end
if limit - removed > 0 then
  for _, member in ipairs(redis.call('ZRANGE', p.tags, 0, limit - removed - 1)) do
    untrack(p, p.tags, member)
    removed = removed + 1
  end
end
if removed >= limit then return {removed, 0} end
for _, field in ipairs(redis.call('HKEYS', p.sizes)) do
  if string.sub(field, 1, 2) ~= 'd:' then
    redis.call('DEL', p.prefix .. ':' .. field)
  end
  forget_size(p, field)
end
redis.call('DEL', p.stale, p.prefix .. ':lock-window', p.sizes, p.tags, p.deps, p.bytes)
redis.call('SREM', PROJECTS, p.id)
redis.call('ZREM', PENDING, p.id)
return {removed, 1}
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
