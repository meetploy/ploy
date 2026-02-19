# Plan: Add Cache Feature to Ploy

Cache is a new Ploy feature backed by Redis, providing simple `get`/`set` (with mandatory TTL) and `delete` operations. It follows the same architectural patterns as DB, Queue, and Workflow.

**Key design decision**: The emulator uses SQLite (same `better-sqlite3` already used for queues/workflows) for the cache service. Production uses Redis. Keys are namespaced by `cacheName` + `key`.

---

## 1. Type Definitions

**File: `packages/types/src/cache.ts`** (new)

Define the `CacheBinding` interface:

```ts
export interface CacheBinding {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, opts: { ttl: number }) => Promise<void>;
  delete: (key: string) => Promise<void>;
}
```

- `get(key)` - returns the cached value or `null`
- `set(key, value, { ttl })` - stores a value; `ttl` is **required** (seconds)
- `delete(key)` - removes a key

**File: `packages/types/src/index.ts`** (edit)

Add `CacheBinding` to the re-exports.

---

## 2. Config Support

**File: `packages/tools/src/ploy-config.ts`** (edit)

- Add `cache?: Record<string, string>` to `PloyConfig` interface
- Add `validateBindings(config.cache, "cache", configFile)` call in `validatePloyConfig`
- Add `config.cache` to `hasBindings()` check

---

## 3. Type Generation (`ploy types`)

**File: `packages/cli/src/commands/types.ts`** (edit)

- Import `CacheBinding` when `config.cache` is present
- Generate `BINDING_NAME: CacheBinding;` properties for each cache binding

---

## 4. Emulator: Cache Runtime Code

**File: `packages/emulator/src/runtime/cache-runtime.ts`** (new)

Export `CACHE_RUNTIME_CODE` string constant containing an `initializeCache(cacheName, serviceUrl)` function that returns a `CacheBinding`-compatible object. Operations call the mock server:

- `get(key)` → `POST {serviceUrl}/cache/get` with `{ cacheName, key }`
- `set(key, value, { ttl })` → `POST {serviceUrl}/cache/set` with `{ cacheName, key, value, ttl }`
- `delete(key)` → `POST {serviceUrl}/cache/delete` with `{ cacheName, key }`

---

## 5. Emulator: Cache Service (SQLite-backed)

**File: `packages/emulator/src/services/cache-service.ts`** (new)

SQLite-backed cache service using the emulator's existing `better-sqlite3`, following the same handler pattern as `queue-service.ts`:

- `createCacheHandlers(db: Database.Database)` returns `{ getHandler, setHandler, deleteHandler }`
- Receives the same `emulatorDb` instance already used for queue/workflow tables
- `getHandler` → SELECT value from cache_entries WHERE cache_name=? AND key=? AND expires_at > now; returns value or null
- `setHandler` → INSERT OR REPLACE with value and `expires_at = now + ttl`
- `deleteHandler` → DELETE from cache_entries WHERE cache_name=? AND key=?

**File: `packages/emulator/src/utils/sqlite.ts`** (edit)

Add cache table to `EMULATOR_SCHEMA`:

```sql
CREATE TABLE IF NOT EXISTS cache_entries (
  cache_name TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (cache_name, key)
);
```

No new dependencies needed — uses existing `better-sqlite3`.

---

## 6. Emulator: Mock Server Wiring

**File: `packages/emulator/src/services/mock-server.ts`** (edit)

Add cache route registration if `config.cache` exists:

```ts
if (config.cache) {
  const cacheHandlers = createCacheHandlers(dbManager.emulatorDb);
  app.post("/cache/get", cacheHandlers.getHandler);
  app.post("/cache/set", cacheHandlers.setHandler);
  app.post("/cache/delete", cacheHandlers.deleteHandler);
}
```

---

## 7. Emulator: Bundler Integration

**File: `packages/emulator/src/bundler/bundler.ts`** (edit)

- Import `CACHE_RUNTIME_CODE` from the new cache runtime module
- In `generateWrapperCode()`: if `config.cache`, add import and binding initialization:
  ```ts
  import { initializeCache } from "__ploy_cache_runtime__";
  // ...
  CACHE_NAME: initializeCache("cache_name", "{mockServiceUrl}"),
  ```
- In `createRuntimePlugin()`: add resolve/load handlers for `__ploy_cache_runtime__`

---

## 8. Emulator: Startup Logging

**File: `packages/emulator/src/emulator.ts`** (edit)

Add cache binding logging alongside DB/Queue/Workflow:

```ts
if (this.config.cache) {
  logger.log(`  Cache bindings: ${Object.keys(this.config.cache).join(", ")}`);
}
```

---

## 9. Production Handler: Cache Runtime

**File: `apps/handler/src/serve.ts`** (edit)

Add `CACHE_RUNTIME_CODE` constant (same pattern as Queue/Workflow runtime strings) with `initializeCache(cacheId, organizationId, sourceProjectId, serviceUrl)` that calls the broker's cache endpoints. Namespace: `cache:{organizationId}:{cacheId}:{key}`.

In `generateWrapperCode()`:
- Handle `cacheBindings` array in `WrapperConfig`
- Import and initialize cache bindings
- Inject into env

In the main fetch handler:
- Extract `cacheBindings` from deployment
- Add `hasCacheBindings` flag
- Inject `__ploy_runtime/cache-runtime.js` module when cache bindings exist

**File: `apps/handler/src/api.ts`** (edit)

- Add `CacheBinding` interface: `{ bindingName: string; cacheId: string; cacheName: string; }`
- Add `cacheBindings?: CacheBinding[]` to `ResolvedDeployment`

---

## 10. Example: `examples/cache-simple/`

New directory modeled on `examples/db-simple/`:

```
examples/cache-simple/
├── index.ts           # Worker with cache endpoints
├── ploy.yaml          # cache: { CACHE: default }
├── package.json       # Similar to db-simple
├── tsconfig.json      # Similar to db-simple
├── env.d.ts           # Auto-generated with CacheBinding
└── emulator.e2e.ts    # E2E test
```

**`ploy.yaml`:**
```yaml
kind: worker
build: pnpm build
out: dist
cache:
  CACHE: default
```

**`index.ts`** endpoints:
- `GET /` - info page listing available endpoints
- `POST /set` - accepts `{ key, value, ttl }`, calls `env.CACHE.set(key, value, { ttl })`
- `GET /get/:key` - calls `env.CACHE.get(key)`, returns value or null
- `DELETE /delete/:key` - calls `env.CACHE.delete(key)`
- `POST /ttl-test` - sets a key with short TTL, immediately gets it (should exist), waits, gets again (should be null)

**`emulator.e2e.ts`** tests:
1. Returns worker info on root endpoint
2. Sets a cache key via `/set`
3. Gets the key via `/get/:key` and verifies the value
4. Deletes the key via `/delete/:key`
5. Confirms the key is gone via `/get/:key`
6. Tests TTL expiry: set with 1s TTL, wait 2s, verify key is gone

---

## 11. Documentation

**File: `apps/docs/content/features/cache.mdx`** (new)

Following the pattern of `db.mdx` and `queues.mdx`:
- Title, description, icon (use `HardDrive`)
- Configuration section (ploy.yaml with `cache:` block)
- Type generation (`ploy types`)
- Basic example (set/get/delete)
- API reference for `get`, `set`, `delete`
- TTL explanation
- Next Steps links

---

## 12. Claude Skill

**File: `skills/cache/SKILL.md`** (new)

Following the pattern of `skills/queue-handler/SKILL.md` and `skills/worker-basic/SKILL.md`:
- Frontmatter with name/description
- Project setup instructions
- Configuration in ploy.yaml
- API reference (`get`, `set` with TTL, `delete`)
- Usage patterns (session caching, rate limiting, response caching)
- Code examples

---

## Files Changed Summary

| # | File | Action |
|---|------|--------|
| 1 | `packages/types/src/cache.ts` | **Create** |
| 2 | `packages/types/src/index.ts` | Edit (add export) |
| 3 | `packages/tools/src/ploy-config.ts` | Edit (add `cache` to config + validation + hasBindings) |
| 4 | `packages/cli/src/commands/types.ts` | Edit (generate CacheBinding types) |
| 5 | `packages/emulator/src/runtime/cache-runtime.ts` | **Create** |
| 6 | `packages/emulator/src/services/cache-service.ts` | **Create** (SQLite-backed) |
| 7 | `packages/emulator/src/utils/sqlite.ts` | Edit (add cache_entries table to schema) |
| 8 | `packages/emulator/src/services/mock-server.ts` | Edit (register cache routes) |
| 9 | `packages/emulator/src/bundler/bundler.ts` | Edit (cache runtime plugin + wrapper code) |
| 10 | `packages/emulator/src/emulator.ts` | Edit (cache binding log) |
| 11 | `apps/handler/src/api.ts` | Edit (add CacheBinding + cacheBindings to deployment) |
| 12 | `apps/handler/src/serve.ts` | Edit (cache runtime code + wrapper generation + injection) |
| 13 | `examples/cache-simple/index.ts` | **Create** |
| 14 | `examples/cache-simple/ploy.yaml` | **Create** |
| 15 | `examples/cache-simple/package.json` | **Create** |
| 16 | `examples/cache-simple/tsconfig.json` | **Create** |
| 17 | `examples/cache-simple/env.d.ts` | **Create** |
| 18 | `examples/cache-simple/emulator.e2e.ts` | **Create** |
| 19 | `apps/docs/content/features/cache.mdx` | **Create** |
| 20 | `skills/cache/SKILL.md` | **Create** |

## Implementation Order

1. Types (`packages/types`) - foundation
2. Config (`packages/tools`) - enables `cache:` in ploy.yaml
3. CLI types command (`packages/cli`) - generates `CacheBinding` in env.d.ts
4. Emulator runtime + service + wiring (packages/emulator) - makes local dev work, SQLite-backed
5. Production handler (apps/handler) - makes deployed cache work
6. Example + E2E test (examples/cache-simple) - validates everything works
7. Docs + Skill - documentation
