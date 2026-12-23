import { logger } from "@meetploy/logger";

import {
	DEFAULT_NEXTJS_CACHE_LIMITS,
	LUA_MEMORY_HELPERS,
	runNextjsCacheScript,
} from "./routes/nextjs-cache-scripts.js";

import type { Redis } from "ioredis";

const DEFAULT_ORGANIZATION_LIMIT_BYTES = 64 * 1024 * 1024;
const MAX_ORGANIZATION_SHARE = 1 / 4;
const TOTAL_SHARE = 1 / 2;
const MEMORY_SAMPLE_MS = 60_000;
const LOG_INTERVAL_MS = 60_000;
const SWEEP_INTERVAL_MS = 10 * 60_000;
const SWEEP_LOCK_KEY = "cache-usage:sweep";
const SCAN_COUNT = 250;
/** Entries one script run may remove, so that it never blocks Redis for long. */
const REMOVE_LIMIT = 1000;
const { entryOverheadBytes: ENTRY_OVERHEAD_BYTES } =
	DEFAULT_NEXTJS_CACHE_LIMITS;

export type CacheStoreRedis = Pick<
	Redis,
	"get" | "set" | "setex" | "info" | "eval" | "evalsha" | "scan"
>;

// Accounting, all without expiry, so that a `volatile-*` policy keeps it:
//   cache-usage:total          bytes of all entries
//   cache-usage:organizations  sorted set: organization -> its bytes
//   cache-usage:<org>:sizes    hash: entry -> its bytes
//   cache-usage:<org>:order    sorted set: entry -> expiry (ms), or
//                              NEVER + time of the write
const LUA_ACCOUNT = `${LUA_MEMORY_HELPERS}
local NEVER = 1e15
local TOTAL, ORGS = 'cache-usage:total', 'cache-usage:organizations'
local function int(n) return string.format('%.0f', n) end
local function account(id)
  local prefix = 'cache-usage:' .. id
  return {id = id, sizes = prefix .. ':sizes', order = prefix .. ':order'}
end
local function used(a) return tonumber(redis.call('ZSCORE', ORGS, a.id) or '0') end
local function total() return tonumber(redis.call('GET', TOTAL) or '0') end
local function size_of(a, entry) return tonumber(redis.call('HGET', a.sizes, entry) or '0') end
local function add(a, bytes)
  if bytes == 0 then return end
  redis.call('ZINCRBY', ORGS, int(bytes), a.id)
  if redis.call('INCRBY', TOTAL, int(bytes)) == 0 then redis.call('DEL', TOTAL) end
end
local function track(a, entry, cost, score)
  add(a, cost - size_of(a, entry))
  redis.call('HSET', a.sizes, entry, int(cost))
  redis.call('ZADD', a.order, int(score), entry)
end
local function close_if_empty(a)
  if redis.call('EXISTS', a.order) == 0 then
    add(a, -used(a))
    redis.call('ZREM', ORGS, a.id)
    redis.call('DEL', a.sizes)
  end
end
local function forget(a, entry)
  add(a, -size_of(a, entry))
  redis.call('HDEL', a.sizes, entry)
  redis.call('ZREM', a.order, entry)
  close_if_empty(a)
end
local early = 0
-- Removes the first entry of an account other than \`keep\`: an expired one, or
-- else the one that expires soonest, or else the oldest without expiry. With
-- \`expired_only\` only the first of these. False when there is none.
local function remove_first(a, keep, now, expired_only)
  local first = redis.call('ZRANGE', a.order, 0, 1, 'WITHSCORES')
  local at = first[1] == keep and 3 or 1
  local entry, score = first[at], tonumber(first[at + 1])
  if not entry then close_if_empty(a) end
  if not entry or (expired_only and score > now) then return false end
  redis.call('UNLINK', entry)
  forget(a, entry)
  if score > now then early = early + 1 end
  return true
end
-- Makes room for an entry of \`cost\` bytes: first within the organization, then
-- among all of them. There the largest one gives way, counting the new entry,
-- so an organization below an equal share keeps its entries. False when the
-- run removed \`remove_limit\` entries and there is still no room.
local function make_room(a, entry, cost, limit, total_limit, remove_limit, now)
  local grows = cost - size_of(a, entry)
  local own_left = true
  for _ = 1, remove_limit do
    if not remove_first(a, entry, now, used(a) + grows <= limit) then
      if used(a) + grows > limit then own_left = false end
      if total() + grows <= total_limit then return true end
      local largest = redis.call('ZREVRANGE', ORGS, 0, 1, 'WITHSCORES')
      local at = largest[1] == a.id and 3 or 1
      local other, other_bytes = largest[at], tonumber(largest[at + 1] or '0')
      if own_left and used(a) + grows >= other_bytes then
        own_left = remove_first(a, entry, now)
      elseif other then
        remove_first(account(other), nil, now)
      else
        return true
      end
    end
  end
  return false
end
`;

// Returns `large` (nothing changed), `more` (still no room, run again), `fits`
// (there is room, but no value was given) or `stored`, and how many entries
// were removed before their expiry.
const SET_SCRIPT = `${LUA_ACCOUNT}
local entry, a, ttl, value = KEYS[1], account(ARGV[1]), ARGV[2], ARGV[8]
local limit, total_limit = tonumber(ARGV[3]), tonumber(ARGV[4])
local cost = charge(tonumber(ARGV[7]), #entry, #entry, tonumber(ARGV[5]))
if cost > limit then return {'large', 0} end
local now = server_now()
if not make_room(a, entry, cost, limit, total_limit, tonumber(ARGV[6]), now) then
  return {'more', early}
end
if not value then return {'fits', early} end
if ttl == '' then
  redis.call('SET', entry, value)
  track(a, entry, cost, NEVER + now)
else
  redis.call('SET', entry, value, 'EX', ttl)
  track(a, entry, cost, now + tonumber(ttl) * 1000)
end
return {'stored', early}
`;

const DELETE_SCRIPT = `${LUA_ACCOUNT}
redis.call('DEL', KEYS[1])
forget(account(ARGV[1]), KEYS[1])
`;

// Removes what expired or is over a limit; 0 when it has to run again.
const TRIM_SCRIPT = `${LUA_ACCOUNT}
local done = make_room(account(ARGV[1]), '', 0, tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), server_now())
return done and 1 or 0
`;

// ARGV: overhead, then pairs of organization and entry.
const ADOPT_SCRIPT = `${LUA_ACCOUNT}
local now = server_now()
for i = 2, #ARGV, 2 do
  local a, entry = account(ARGV[i]), ARGV[i + 1]
  local ttl = redis.call('PTTL', entry)
  if ttl ~= -2 and redis.call('HEXISTS', a.sizes, entry) == 0 then
    local cost = charge(redis.call('STRLEN', entry), #entry, #entry, tonumber(ARGV[1]))
    track(a, entry, cost, now + (ttl == -1 and NEVER or ttl))
  end
end
`;

const REMOVE_SCRIPT = `
for i = 1, #ARGV do redis.call('UNLINK', ARGV[i]) end
`;

// Sums up the total again and returns the organizations.
const LIST_SCRIPT = `
local organizations = redis.call('ZRANGE', 'cache-usage:organizations', 0, -1, 'WITHSCORES')
local ids, sum = {}, 0
for i = 1, #organizations, 2 do
  ids[#ids + 1] = organizations[i]
  sum = sum + tonumber(organizations[i + 1])
end
if #ids == 0 then
  redis.call('DEL', 'cache-usage:total')
else
  redis.call('SET', 'cache-usage:total', string.format('%.0f', sum))
end
return ids
`;

const DROP_ACCOUNTS_SCRIPT = `
for _, id in ipairs(redis.call('ZRANGE', 'cache-usage:organizations', 0, -1)) do
  redis.call('UNLINK', 'cache-usage:' .. id .. ':sizes', 'cache-usage:' .. id .. ':order')
end
redis.call('DEL', 'cache-usage:organizations', 'cache-usage:total')
`;

interface CacheLimits {
	organization: number;
	total: number;
}

function bytesSetting(name: string): number | undefined {
	const raw = process.env[name]?.trim() ?? "";
	return /^[1-9]\d*$/.test(raw) ? Number(raw) : undefined;
}

/**
 * What the cache may hold, or undefined for no limit: with an `allkeys-*`
 * policy Redis makes room by itself. Without `maxmemory`, half of the
 * machine's memory counts as the memory of Redis.
 */
function resolveLimits(memoryInfo: string): CacheLimits | undefined {
	const field = (name: string) =>
		Number(new RegExp(`^${name}:(\\d+)`, "m").exec(memoryInfo)?.[1] ?? 0);
	const memory = field("maxmemory") || field("total_system_memory") / 2;
	if (memory === 0 || /^maxmemory_policy:allkeys-/m.test(memoryInfo)) {
		return undefined;
	}
	const total =
		bytesSetting("CACHE_TOTAL_LIMIT_BYTES") ?? Math.floor(memory * TOTAL_SHARE);
	const organization =
		bytesSetting("CACHE_ORGANIZATION_LIMIT_BYTES") ??
		Math.min(
			DEFAULT_ORGANIZATION_LIMIT_BYTES,
			Math.floor(memory * MAX_ORGANIZATION_SHARE),
		);
	return { total, organization: Math.min(organization, total) };
}

const isOutOfMemory = (error: unknown): boolean =>
	error instanceof Error && error.message.includes("OOM");

/** The ones of these ids that belong to an organization. */
export type OrganizationsCheck = (ids: string[]) => Promise<Set<string>>;

export interface CacheStore {
	/** False when the value alone is larger than the organization's limit. */
	set: (
		organizationId: string,
		key: string,
		value: string,
		ttlSeconds?: number,
	) => Promise<boolean>;
	delete: (organizationId: string, key: string) => Promise<void>;
	/**
	 * Counts entries that are not counted yet, such as those of a version
	 * without limits, and removes what expired or is over a limit.
	 */
	sweep: (organizations: OrganizationsCheck) => Promise<void>;
	/** Sweeps now and regularly. Returns a cleanup that waits for a sweep. */
	startSweeper: (organizations: OrganizationsCheck) => () => Promise<void>;
}

/**
 * Customer cache entries. They share Redis with the platform's streams and
 * queues, so each organization has a limit and all of them together have one.
 * Only cache entries are ever removed to stay within them.
 */
export function createCacheStore(
	redis: CacheStoreRedis,
	now: () => number = Date.now,
): CacheStore {
	let sample:
		| { at: number; limits: Promise<CacheLimits | undefined> }
		| undefined;
	let logged = { at: 0, organizations: new Set<string>() };

	const run = (script: string, ...args: (string | number)[]) =>
		runNextjsCacheScript(redis, script, 0, ...args);

	const currentLimits = async (): Promise<CacheLimits | undefined> => {
		if (!sample || now() - sample.at >= MEMORY_SAMPLE_MS) {
			sample = { at: now(), limits: redis.info("memory").then(resolveLimits) };
		}
		const { limits } = sample;
		try {
			return await limits;
		} catch (error) {
			sample = undefined;
			throw error;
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
			logger.warn("Cache limit reached", { organizationId, ...details });
		}
	};

	const adoptEntries = async (
		organizations: OrganizationsCheck,
	): Promise<void> => {
		const known = new Map<string, boolean>();
		let cursor = "0";
		do {
			const [next, keys] = await redis.scan(
				cursor,
				"COUNT",
				SCAN_COUNT,
				"TYPE",
				"string",
			);
			cursor = next;
			const owned = keys.flatMap((key) => {
				const end = key.indexOf(":");
				return end > 0 ? [{ id: key.slice(0, end), key }] : [];
			});
			const unknown = [...new Set(owned.map(({ id }) => id))].filter(
				(id) => !known.has(id),
			);
			if (unknown.length > 0) {
				const found = await organizations(unknown);
				unknown.forEach((id) => known.set(id, found.has(id)));
			}
			const entries = owned.filter(({ id }) => known.get(id));
			if (entries.length === 0) {
				continue;
			}
			try {
				await run(
					ADOPT_SCRIPT,
					ENTRY_OVERHEAD_BYTES,
					...entries.flatMap(({ id, key }) => [id, key]),
				);
			} catch (error) {
				if (!isOutOfMemory(error)) {
					throw error;
				}
				// Redis is full, so there is no room to count these entries.
				await run(REMOVE_SCRIPT, ...entries.map(({ key }) => key));
				logger.warn("Cache entries removed because Redis is full", {
					removedEntries: entries.length,
				});
			}
		} while (cursor !== "0");
	};

	const sweep = async (organizations: OrganizationsCheck): Promise<void> => {
		const limits = await currentLimits();
		if (!limits) {
			await run(DROP_ACCOUNTS_SCRIPT);
			return;
		}
		await adoptEntries(organizations);
		for (const id of (await run(LIST_SCRIPT)) as string[]) {
			let done: unknown;
			do {
				done = await run(
					TRIM_SCRIPT,
					id,
					limits.organization,
					limits.total,
					REMOVE_LIMIT,
				);
			} while (done === 0);
		}
	};

	return {
		async set(organizationId, key, value, ttlSeconds) {
			// Without the settings of Redis the entry is stored and counted later.
			const limits = await currentLimits().catch(() => undefined);
			if (!limits) {
				if (ttlSeconds === undefined) {
					await redis.set(key, value);
				} else {
					await redis.setex(key, ttlSeconds, value);
				}
				return true;
			}

			let removedEntries = 0;
			const attempt = async (...parts: string[]): Promise<string> => {
				const [outcome, removed] = (await runNextjsCacheScript(
					redis,
					SET_SCRIPT,
					1,
					key,
					organizationId,
					ttlSeconds ?? "",
					limits.organization,
					limits.total,
					ENTRY_OVERHEAD_BYTES,
					REMOVE_LIMIT,
					Buffer.byteLength(value),
					...parts,
				)) as [string, number];
				removedEntries += removed;
				return outcome;
			};
			let outcome = await attempt(value);
			while (outcome === "more") {
				// Without the value, which may be large, until there is room.
				outcome = await attempt();
				if (outcome === "fits") {
					outcome = await attempt(value);
				}
			}

			const stored = outcome === "stored";
			if (!stored || removedEntries > 0) {
				logLimitReached(organizationId, { limits, stored, removedEntries });
			}
			return stored;
		},
		async delete(organizationId, key) {
			await runNextjsCacheScript(redis, DELETE_SCRIPT, 1, key, organizationId);
		},
		sweep,
		startSweeper(organizations) {
			let running: Promise<void> | undefined;
			const tick = () => {
				running ??= redis
					// One broker at a time; a little shorter than the interval, so
					// that the next tick finds it free.
					.set(SWEEP_LOCK_KEY, "1", "PX", SWEEP_INTERVAL_MS - 30_000, "NX")
					.catch((error: unknown) => {
						// A full Redis needs the sweep most.
						if (isOutOfMemory(error)) {
							return "OK";
						}
						throw error;
					})
					.then((locked) => (locked ? sweep(organizations) : undefined))
					.catch((error: unknown) => {
						logger.warn("Cache sweep failed", {
							error: error instanceof Error ? error.message : String(error),
						});
					})
					.finally(() => {
						running = undefined;
					});
			};
			const interval = setInterval(tick, SWEEP_INTERVAL_MS);
			interval.unref();
			tick();
			return async () => {
				clearInterval(interval);
				await running;
			};
		},
	};
}
