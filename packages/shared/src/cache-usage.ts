/**
 * Lua functions that keep count of the cache entries of organizations. The
 * keys have no expiry, so that a `volatile-*` policy keeps them:
 *
 * - `cache-usage:total`: bytes of all entries
 * - `cache-usage:organizations`: sorted set, organization -> its bytes
 * - `cache-usage:<org>:sizes`: hash, entry -> its bytes
 * - `cache-usage:<org>:written`: sorted set, entry -> time of its last write
 * - `cache-usage:<org>:expiry`: sorted set, entry -> time of its expiry
 */
export const CACHE_USAGE_LUA = `
local TOTAL, ORGS = 'cache-usage:total', 'cache-usage:organizations'
local function int(n) return string.format('%.0f', n) end
local function account(id)
  local prefix = 'cache-usage:' .. id
  return {
    id = id,
    sizes = prefix .. ':sizes',
    written = prefix .. ':written',
    expiry = prefix .. ':expiry',
  }
end
local function used(a) return tonumber(redis.call('ZSCORE', ORGS, a.id) or '0') end
local function size_of(a, entry) return tonumber(redis.call('HGET', a.sizes, entry) or '0') end
local function add(a, bytes)
  if bytes == 0 then return end
  redis.call('ZINCRBY', ORGS, int(bytes), a.id)
  if redis.call('INCRBY', TOTAL, int(bytes)) == 0 then redis.call('DEL', TOTAL) end
end
local function close_if_empty(a)
  if redis.call('EXISTS', a.written) == 0 then
    redis.call('DEL', a.sizes, a.expiry)
    add(a, -used(a))
    redis.call('ZREM', ORGS, a.id)
  end
end
-- Starts with a command that a full Redis accepts, so that it accepts the rest.
local function forget(a, entry)
  local size = size_of(a, entry)
  redis.call('HDEL', a.sizes, entry)
  redis.call('ZREM', a.written, entry)
  redis.call('ZREM', a.expiry, entry)
  add(a, -size)
  close_if_empty(a)
end
`;

/**
 * Removes cache entries and gives their bytes back. KEYS: the entries of one
 * organization, ARGV[1]: its id. Returns how many of them existed.
 */
export const REMOVE_CACHE_ENTRIES_SCRIPT = `${CACHE_USAGE_LUA}
local a, removed = account(ARGV[1]), 0
for _, entry in ipairs(KEYS) do
  removed = removed + redis.call('UNLINK', entry)
  forget(a, entry)
end
return removed
`;
