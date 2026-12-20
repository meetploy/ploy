# Next.js ISR and on-demand revalidation on Ploy

Status: proposal. First user: Inferray (`/pricing`, `/models`, model detail, `/vs`, blog).

## Goal

Next.js apps on Ploy can use, with no adapter configuration of their own:

- `export const revalidate = N` (time-based ISR, stale-while-revalidate);
- `revalidateTag` / `revalidatePath` (on-demand), callable from a route handler or server action **and** from the app's cron, queue or workflow handlers.

Inferray target: `/pricing` time to first byte ≈ 0.39 s (today's static-hit figure), with prices at most 60 s stale.

## 1. How Ploy builds and serves Next.js today

### Build

- Adapter: `@opennextjs/cloudflare` 1.20.10 (`apps/builder/src/services/build-nextjs.ts:49`), output `.open-next/worker.js` plus `.open-next/assets` (wrangler config written at `build-nextjs.ts:507-519`, `run_worker_first: true`).
- `setupNextJsProject` (`build-nextjs.ts:407-497`) generates `open-next.config.ts`:
  - default (`nextjs.cache` unset/`disabled`): `prerenderedImages`, a read-only incremental cache whose `set`/`delete` do nothing;
  - `nextjs.cache: static`: OpenNext `static-assets-incremental-cache` + `enableCacheInterception`.
  - Both answer only GET/HEAD (`ployRequestMethod`, `build-nextjs.ts:419-424`). A project-owned `open-next.config.ts` is preserved, and combining one with `nextjs.cache` fails the build (`build-nextjs.ts:482-486`).
- `prepareNextJsStaticCache` (`build-nextjs.ts:1002-1031`) **rejects any route with `revalidate`** and copies `.open-next/cache` into `assets/cdn-cgi/_next_cache`.
- `ploy.yaml` validation: `packages/tools/src/ploy-config.ts:1697-1727` accepts only `cache: disabled | static`.

### Request path

```mermaid
flowchart LR
  C[Client] --> LB[Google Gateway LB<br/>no Cloud CDN]
  LB --> P[Caddy ploy-proxy<br/>Souin cache: static exts only]
  P -- spread hash on Host --> H[Handler shard pod<br/>workerd]
  H --> I[Deployment isolate<br/>env.loader]
  I --> A[ASSETS: GCS<br/>sites/project/deployment/]
  I --> B[Broker: Redis cache, SQLite state]
```

Paths starting with `infra/` are in the separate `polarlightsllc/infra` repository (`main` at `454f887` when M0 checked them).

- LB: GKE Gateway (`infra/k8s/base/ploy-edge-gateway/routes.yaml`, `policies.yaml`). The `GCPBackendPolicy` sets timeout, Cloud Armor and logging only. Cloud CDN is off.
- Caddy (`infra/k8s/base/ploy-edge/Caddyfile:303-313`, `479-487`): a Souin `cache` on per-pod badger disk, selected **only** for `@all_static` (`/_next/static/*`, `*.js`, `*.css`, images, fonts). HTML and RSC never enter it, so `s-maxage` on a page has no effect: no `Age` header, no hits. `lb_policy spread X-Shard-Key` rendezvous-hashes the Host to a handler pod.
- Handler: two shard Deployments, HPA 1-6 pods each (`infra/k8s/base/ploy-edge/handler.yaml`). `loadDeploymentWorker` (`apps/handler/src/serve.ts:1295`) loads the deployment's modules from GCS into a dynamic isolate and wraps them (`generateWrapperCode`, `serve.ts:2337`).
- Static cache reads: the isolate's scoped ASSETS fetch reads `cdn-cgi/_next_cache/*` (`tryServeDynamicAsset`, `serve.ts:2222-2238`); public requests for that path get 404 (`apps/handler/src/load.ts:21`, `serve.ts:3638`).

### Storage Ploy already runs

| Binding | Backend                                              | Shape                              | Notes                                                                                                        |
| ------- | ---------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `cache` | Redis via broker (`apps/broker/src/routes/cache.ts`) | string get/set/delete, `setex` TTL | strongly consistent within the region; the Redis is shared with streams/queues (`infra/.../broker.yaml:109`) |
| `state` | SQLite KV via broker                                 | KV with metadata, expiration       | durable, per-binding database                                                                                |
| `fs`    | GCS bucket                                           | objects                            | large values, higher latency                                                                                 |
| assets  | GCS, per deployment                                  | read-only                          | today's static cache                                                                                         |

There is one region (`infra/k8s/overlays/regions/us-central1`).

### Why Inferray is slow

With `revalidate` the build fails under `cache: static`, and without a writable cache every ISR route renders on every request (0.5-1.9 s TTFB). `s-maxage` is ignored because nothing between the client and the isolate caches HTML.

## 2. Options

### A. Writable incremental cache (OpenNext overrides backed by Ploy)

Generate an `open-next.config.ts` whose overrides talk to a **platform-owned** Next cache service (Redis through the broker), never to a customer-visible binding.

| Piece                 | Design                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| incrementalCache      | Key `isr:{<projectId>}:e:<deploymentId>:<cacheType>:<sha256(key)>` in a dedicated logical Redis DB, value JSON `{ value, lastModified }`, binary bodies base64. The entry's tags travel inside `value.meta.headers["x-next-cache-tags"]`, which OpenNext reads back on every `get` before asking the tag cache (M0 finding a2), so no separate tag→entry index is needed. The build scope is the **Ploy deployment id from trusted wrapper props**, not `OPEN_NEXT_BUILD_ID` (M0 finding a4). On a miss, fall back to the build-time prerender in deployment assets (the current static-assets reader), so a new deploy starts warm. TTL = clamp(2 × revalidate, 1 h, 7 d), refreshed on write. **Deliberate deviation:** `revalidate: false` entries also expire after 7 d, so an on-demand-only page renders once more per week even without `revalidateTag`; the bounded TTL is required by the shared-Redis rules. When such an entry expires, the seed is served only if no tag of it was revalidated after the build, and a seed older than the 30 d tag TTL is reported stale, so an expired tag record cannot resurrect pre-revalidation content. |
| tagCache (`nextMode`) | Key `isr:{<projectId>}:t:<tag>` → `{ revalidatedAt, stale, expire }`, project-scoped (not build-scoped) so a revalidation also covers a rollback target. TTL 30 d. Each request batch-reads its tags with one `MGET`, memoised per request in OpenNext's `requestCache`. Path revalidation uses Next's implicit `_N_T_/<path>` tags.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| queue (SWR)           | A Ploy queue override (not OpenNext's `MemoryQueue`, whose `send` awaits the whole render; M0 findings a5 and a6) returns at once and runs `ctx.waitUntil` of: per-isolate dedup, cross-pod dedup with `SET NX PX 30000` on `isr:{<projectId>}:l:<deploymentId>:<sha256(MessageBody.url)>` (the full URL including the query, so `/search?q=a` and `/search?q=b` do not share a lock), then a HEAD self-request with `x-prerender-revalidate` + `x-isr: 1`. The self-request goes through a private `PloyDeploymentService` loopback pinned to the **same deployment** (M0 finding b2), not a `WORKER_SELF_REFERENCE` on `env` (Pages Router `res.revalidate` needs a narrow `WORKER_SELF_REFERENCE` facade over the same loopback, M0 finding a7).                                                                                                                                                                                                                                                                                                                                                                                                       |
| cachePurge            | none in phase 1 (no edge HTML cache)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

- **Multi-instance consistency:** one regional Redis behind the broker, so every handler pod sees a write immediately. There is no per-isolate memory cache beyond OpenNext's per-request tag memo. A future second region needs tag writes fanned out to every region (entries can stay regional).
- **Cold starts:** a hit still needs the isolate (as static hits do today). The gain is skipping render and data fetches. Isolate eviction is unchanged (handler loader budget).
- **Per-deploy keys:** the deployment id is in every entry key, so a deploy never serves another build's HTML or RSC (this matters for skew protection and `x-nextjs-deployment-id`). Old entries age out by TTL.
- **Limits (corrected by M0 finding d and by the review of this plan):** per-project quota 64 MiB covering entries **and** tag records, 1 MiB per entry, at most 10,000 tag records per project and 256 characters per tag (Next's own limit), a TTL on every entry, tag and lock, and a 256 MiB ceiling for all **charged** ISR bytes on the shared 1 GiB instance, all enforced by Lua scripts. The ceiling only protects the instance if the charged bytes track real memory: the first accounting (value bytes plus a fixed 256 bytes per entry) under-counted real memory 2.7-10×, so the ceiling alone was not a safety bound (see "Shared-instance safety, corrected" in M0 finding d). The logical DB only separates the keyspace; it is not an eviction domain, so safety rests on real accounting, the ceiling with fair share, a real-memory valve, a circuit breaker and a runtime off switch together. An oversized or over-quota entry is not stored (log + `x-ploy-cache: bypass`) and renders every time. No dedicated instance.
- **Fail open:** every override call has its own timeout and swallows errors. A failed entry read is a miss, a failed tag read counts as "revalidated" (so the page renders instead of serving possibly stale content), a failed write or lock is dropped, so a cache error never turns a page render into a 5xx. The one deliberate exception, added in M2 (https://github.com/meetploy/ploy/pull/782, "M2 review fixes"): a `revalidateTag`/`revalidatePath` in a route handler or server action that did not take effect answers a retryable 503, because acknowledging it would let a page the caller believes invalidated be served as fresh.
- **Cost:** Redis memory only, about 50-150 KB per HTML+RSC pair for Inferray-sized pages, and the broker hop is a sub-ms to low-ms regional RTT. No new GCP products.

### B. Edge HTML caching honouring `s-maxage` + `stale-while-revalidate`

| Variant                        | Pros                                                                      | Cons                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Caddy Souin (already deployed) | Skips the handler and isolate entirely; supports surrogate keys and stale | Per-pod badger means N proxy pods = N misses, and purge must fan out to every pod (or move to a shared storer). Must vary on `RSC`, `Next-Router-State-Tree`, `Next-Router-Prefetch`, `Next-Url` and cookies, and on the deployment (the edge resolves no deployment id). Wrong `s-maxage` from an app leaks personalised HTML. Access-protected hosts must bypass. |
| Cloud CDN on the LB            | Global POPs, lowest TTFB far from us-central1                             | Not configured on the Gateway today. Invalidation is path/host-based, takes minutes and is rate-limited, so a 60 s on-demand target isn't realistic. Adds per-GB and per-lookup cost. Cache keys per host for thousands of customer domains.                                                                                                                        |

Edge caching alone does **not** give Next semantics: `revalidateTag` must map to surrogate-key purges, and time-based ISR relies on SWR at the edge, which still needs a writable origin cache or every revalidation renders from scratch on whichever pod is hit.

### C. Both

A is the source of truth. Edge caching is an optional layer for anonymous GET HTML, purged from the tag cache's write path. It is worth doing only once A is proven and only if TTFB below the static-hit figure is needed.

## 3. Recommendation

Ship **A** as `nextjs.cache: isr`. Treat **B (Caddy, shared storer, surrogate-key purge)** as a later opt-in. Cloud CDN is out of scope.

```mermaid
flowchart TD
  subgraph Build
    BN[build-nextjs.ts<br/>cache: isr] --> OC[generated open-next.config.ts<br/>ploy overrides]
    BN --> SEED[build-time prerenders in assets]
  end
  subgraph Request
    ISO[Deployment isolate] --> OV[ploy incremental/tag/queue overrides]
    OV --> PB[private __ployNextCache<br/>via PloyScopedService]
    OV -. miss .-> SEED
  end
  PB --> BR[broker /nextjs-cache routes]
  BR --> R[(Redis)]
  CRON[cron / queue / workflow handler] --> HELP["@meetploy/nextjs revalidateTag"]
  HELP --> PB
```

### Components

1. **Broker `nextjs-cache` routes** (`apps/broker/src/routes/`): `get`, `set` (size and quota check), `delete`, `tags/get` (MGET), `tags/revalidate`, `lock`. Scoped by `organizationId` + `projectId` + `deploymentId` taken from the scoped runtime path the handler pins, never from the caller's body.
2. **Handler**: a private broker scope through the `PloyScopedService` loopback (`apps/handler/src/scoped-service.ts`) plus a private self-binding through `PloyDeploymentService` pinned to the deployment itself. The wrapper closes over both and exposes only a resource-scoped facade (`get`/`set`/`delete`/`tags`/`revalidate(path)`) as a non-enumerable `userEnv.__PLOY_NEXT_CACHE`, as AGENTS.md allows. The mode flag comes from the deployment's `ploy-manifest.json` (`BuildManifest`, `apps/handler/src/load.ts:187`), not from the resolver (corrected by M0 finding b3).
3. **Builder**: `cache: isr` writes a new generated config that imports Ploy's overrides from a file the builder writes next to it (`.ploy/nextjs-isr-overrides.mjs`, built from `packages/shared`), so the app needs no extra dependency (corrected by M0 finding b3). It keeps the build-time cache copy as the seed, skips the `revalidate` rejection for `isr` only, and records `nextjs: { cache: "isr" }` in `ploy-manifest.json`.
4. **`@meetploy/nextjs` helpers**: `revalidateTag(tag)` and `revalidatePath(path, type?)` that work outside a Next request (cron, queue, workflow) by writing the tag cache through the same facade. Inside Next, the stock `next/cache` APIs keep working.
5. **Observability**: `x-ploy-cache: hit|stale|miss|bypass` and `age` on responses. Counters per project (hits, stale, revalidations, bytes) for the dashboard.

### App API

```yaml
kind: nextjs
nextjs:
  cache: isr # disabled (default) | static | isr
```

```ts
// app/pricing/page.tsx
export const revalidate = 60;

// worker/index.ts (cron)
import { revalidateTag } from "@meetploy/nextjs";
export default {
  async scheduled(_e, env) {
    if (await modelListHashChanged(env)) await revalidateTag("models");
  },
} satisfies Ploy;
```

- `static` stays read-only. `isr` is a superset: it reads build-time prerenders first and adds writes, tags and SWR.
- A project-owned `open-next.config.ts` plus `nextjs.cache` still fails the build, unchanged.
- `ploy dev` keeps `next dev`, which has its own cache. In the emulator, `revalidateTag` from handlers is a logged no-op.

### How an app confirms a hit

| Header                                            | Meaning                                              |
| ------------------------------------------------- | ---------------------------------------------------- |
| `x-nextjs-cache: HIT` / `STALE` / `MISS`          | set by Next/OpenNext for the render path             |
| `x-opennext-cache: HIT`                           | served by cache interception before render           |
| `x-ploy-cache: hit` / `stale` / `miss` / `bypass` | Ploy's view, including oversize and non-GET bypasses |
| `age`                                             | seconds since the entry's `lastModified`             |

### Migration

1. Apps on `cache: static` with no `revalidate`: no change. Switching to `isr` is safe and adds nothing until they revalidate.
2. Apps with `revalidate` and no `nextjs.cache`: they render on every request today. Adding `cache: isr` enables caching. We don't change the default until after GA plus one release.
3. Apps with their own `open-next.config.ts`: unchanged. Docs explain removing it to adopt `isr`.
4. Docs: rewrite "Build-time page cache" in `apps/docs/content/nextjs/index.mdx:79-112` and `packages/cli/docs/index.md:29-32`, and add a changelog entry.

## 4. Milestones

| #             | Scope                                                                                                                                                                                                                                                                                                  | Effort |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| M0            | Spike: run OpenNext memory-queue + KV-style overrides against a stub in the handler; confirm `waitUntil`, the self-fetch with `x-prerender-revalidate` (`NEXT_PREVIEW_MODE_ID` via `patchOpenNextPreviewProps`), and stale serving                                                                     | 1-2 d  |
| M1            | Broker `nextjs-cache` routes with Lua-enforced quota, max entry size, TTLs and global ceiling, Redis key layout, unit tests (including cross-project isolation); handler private broker scope through `PloyScopedService`, self-binding through `PloyDeploymentService`, manifest flag, wrapper facade | 4-6 d  |
| M2            | Builder `cache: isr` config validation + generated overrides; seed from assets; `examples/nextjs-isr` e2e (time-based: nonce stable within the window and changes after it; tag: route calls `revalidateTag`, next GET is fresh; RSC and HEAD parity; deploy isolation by deployment id)               | 4-5 d  |
| M3            | `@meetploy/nextjs` `revalidateTag`/`revalidatePath` for handlers, emulator no-op, e2e from a cron tick                                                                                                                                                                                                 | 2-3 d  |
| M4            | `x-ploy-cache`/`age`, aggregate metrics and per-project usage logs, docs, changelog                                                                                                                                                                                                                    | 2-3 d  |
| M5 (optional) | Edge HTML cache in Caddy: shared storer, vary rules, surrogate-key purge from `tags/revalidate`, opt-in flag                                                                                                                                                                                           | 1-2 wk |

M0-M4 come to about 3 engineer-weeks.

## 5. Testing with Inferray

1. Inferray branch: `nextjs.cache: isr`, `export const revalidate = 60` on `/pricing`, `/models`, model detail, `/vs` and blog; tag fetches `models`/`prices`. The cron computes the model-list hash and calls `revalidateTag("models")` when it changes.
2. Deploy a preview, then run `node scripts/check-page-cache.mjs https://<preview-host>` extended to accept `x-ploy-cache` and `STALE`.
3. **Latency:** from the same machine and session, 50 reused-connection GETs of `/pricing` after one warm-up. p50 `time_starttransfer` ≤ the `cache: static` hit baseline (≈ 0.39 s); `x-nextjs-cache: HIT` or `x-ploy-cache: hit` on ≥ 95%.
4. **Staleness:** change a price in the source. Time-based: the first request after 60 s returns `STALE` and the next one shows the new price, so worst case ≈ 60 s + one render. Tag path: after the cron's `revalidateTag`, the next GET shows the new price within the cron interval.
5. **Safety:** RSC requests never get HTML, cookies and draft mode bypass, a new deployment serves its own build (`x-nextjs-deployment-id` matches), and a rollback honours tags written after it was built.

Inferray's TTFB floor is network and TLS (`docs/page-cache.md`: TCP ≈ 0.25 s, TLS ≈ 0.50 s on a fresh connection). Only edge caching (M5) or a closer POP lowers that.

## Risks and open questions

- **OpenNext coupling:** Ploy already patches OpenNext internals (`patchOpenNextOnMatchHeaders`, `patchOpenNextPreviewProps`, `patchOpenNextAssetResolver`). The override interfaces (`IncrementalCache`, `NextModeTagCache`, `Queue`) are public but change between minors, so pin the version and cover it with e2e.
- **Shared Redis:** cache entries share an instance with broker streams and queues. Quotas and a ceiling over counted bytes are only as good as the counting: the first design under-counted real memory 2.7-10×. What keeps ISR below `maxmemory` is the set in M0 finding d ("Shared-instance safety, corrected"): real accounting, the real-memory valve at 70% of `maxmemory`, fair share at the ceiling, the circuit breaker and the runtime off switch. All of it must exist before the first rollout, not at GA.
- **Isolation:** keys come only from trusted wrapper props. The private binding must not reach customer `env` (`disallow_importable_env` stays).
- **Revalidation storms:** Redis locks dedup across pods. The background revalidation re-enters the handler as its own invocation (M0 finding b2), so its render counts against that invocation's `cpuLimitMs`, not the stale request's; the stale request's `waitUntil` only waits on I/O. `MAX_IN_FLIGHT_SERVICE_CALLS` (512 per organization) bounds the fan-out.
- **Multi-region (future):** tag writes must reach every region's Redis, or move to the primary-region Postgres with a short per-region memo.
- **Inferray specifics to confirm:** that its cron runs in the Next deployment's `handlers.js` rather than a separate project (if separate, a project API endpoint `POST /v1/projects/{id}/nextjs/revalidate` moves into M3), and which data fetches carry tags.

## M0 findings

Evidence is from `origin/main` at `3b8fafa2` (ploy), `454f887` (infra), `@opennextjs/cloudflare` 1.20.10, `@opennextjs/aws` 4.1.9 (the version it resolves to) and `next` 16.4.5, as pinned by the branch's `pnpm-lock.yaml:17778` and installed in this worktree (the main checkout's `node_modules` still holds a stale `next` 16.4.0 store from an older lockfile; line numbers here are from the 16.4.5 store). OpenNext paths are relative to each package's `dist/`. The spike code was throwaway and is not committed.

### a. OpenNext runtime contracts

1. **`incrementalCache`** (`aws/types/overrides.d.ts:102-107`): `get(key, cacheType?) → { value?, lastModified?, shouldBypassTagCache? } | null`, `set(key, value, cacheType?)`, `delete(key)`, `name`. `cacheType` is `"cache" | "fetch" | "composable"` (`aws/types/cache.d.ts:66`).
   - Page/route values are `CachedFile` (`overrides.d.ts:31-72`): `{ type: "app", html, rsc?, meta?: { status, headers, postponed }, segmentData? }` for app pages (HTML and RSC live in **one** entry), `{ type: "page", html, json }` for pages router, `{ type: "route", body, meta }` for route handlers (binary bodies are base64, `aws/adapters/cache.js:219-233`), `{ type: "redirect", props }`. `revalidate` rides along on the value (`overrides.d.ts:96-101`, `cache.js:217`).
   - Fetch cache: `{ kind: "FETCH", data: { headers, body, url, status?, tags? }, tags? }` (`overrides.d.ts:73-85`), written with `cacheType "fetch"` (`cache.js:283-285`).
   - `"use cache"`: `StoredComposableCacheEntry` (`cache.d.ts:127-137`, value is a string), via `aws/adapters/composable-cache.js:40,98`.
   - Every adapter call already catches and turns errors into a miss (`cache.js:71-75`, `189-193`, `301-303`; `cacheInterceptor.js:433-437`), but nothing bounds latency, so the Ploy overrides must time out on their own.
2. **`tagCache` in `nextMode`** (`overrides.d.ts:143-160`): `getLastRevalidated(tags) → ms`, `hasBeenRevalidated(tags, lastModified?) → boolean`, `writeTags((string | { tag, stale?, expire? })[])`, optional `getPathsByTags(tags)` (only used for CDN invalidation, `cache.js:316-351`; Ploy omits it in phase 1) and optional `isStale(tags, lastModified?)` (Next 16 SWR for tags, `aws/utils/cache.js:13-27`). Tags of an entry come from `meta.headers["x-next-cache-tags"]` (`utils/cache.js:88-101`). `revalidateTag` writes `{ tag, expire: now }`, or `{ tag, stale: now, expire: now + expire }` with a profile (`cache.js:318-335`). The KV reference implementation (`cloudflare/api/overrides/tag-cache/kv-next-tag-cache.js:88-164`) gives the exact fresh/stale/expired comparison to copy, and memoises per request through `store.requestCache` (`:188-191`). `writeTags` needs the OpenNext ALS store (`utils/cache.js:116-121`), so it is a no-op outside a Next request.
3. **`queue`** (`overrides.d.ts:4-17`): `send({ MessageBody: { host, url, lastModified, eTag }, MessageDeduplicationId, MessageGroupId })`.
4. **Build id at runtime:** `process.env.OPEN_NEXT_BUILD_ID = NextConfig.deploymentId ?? BuildId` and `NEXT_PREVIEW_MODE_ID = prerender-manifest preview.previewModeId` (`aws/adapters/config/index.js:29-31`). Ploy injects `NEXT_DEPLOYMENT_ID` at build (`apps/builder/src/services/build.ts:696`), so today it equals the Ploy deployment id, but the value is readable and settable by customer code. **Decision:** Ploy keys entries by the deployment id from trusted wrapper props; `OPEN_NEXT_BUILD_ID` is only used to locate the build-time seed in assets (`static-assets-incremental-cache.js:42-51`). `__BUILD_TIMESTAMP_MS__` is the seed's `lastModified` (`static-assets-incremental-cache.js:28`, set at build in `cli/build/open-next/compile-init.js:25`).
5. **HIT/STALE/MISS and `queue.send`:**
   - Cache interception (`enableCacheInterception`, `aws/core/routingHandler.js:183-191`) skips `next-action`, `x-prerender-revalidate`, non-GET/HEAD and preview cookies (`cacheInterceptor.js:324-338`), reads `incrementalCache.get`, checks `hasBeenRevalidated` for `app`/`route` (`:375-383`) and `isStale` (`:385-387`), then `computeCacheControl` decides stale as `age ≥ revalidate` or tag-stale, sets `x-opennext-cache: HIT|STALE`, and **awaits** `globalThis.queue.send` before answering (`:27-91`).
   - Normal route: Next sets `x-nextjs-cache: MISS|STALE|HIT|REVALIDATED` (`next/dist/build/templates/app-route.js:329`, and the same in the app-page runtime). `Cache.getIncrementalCache` reports a tag-stale entry by returning an old `lastModified` (`cache.js:92-103`, `utils/cache.js:42-55`). `createServerResponse` then calls `revalidateIfRequired`, which awaits `queue.send` for `STALE` (`aws/core/routing/util.js:282-320`, `365-376`).
   - Writes (`cache.js:195-210`) are registered with the request's `pendingPromiseRunner`, which hands them to `waitUntil` (`aws/utils/promise.js:47-75`).
6. **Memory queue self-request** (`cloudflare/api/overrides/queue/memory-queue.js:20-58`): needs `getCloudflareContext().env.WORKER_SELF_REFERENCE`, sends `HEAD https://<host><url>` with `x-prerender-revalidate: process.env.NEXT_PREVIEW_MODE_ID` and `x-isr: 1`, times out after 10 s, dedups per isolate and treats anything but `200` + `x-nextjs-cache: REVALIDATED` as a failure. `send` **awaits the render**, so as is it would delay the stale response by a full render in both paths above. The middleware trusts `x-isr` only with the matching preview id (`aws/core/routing/middleware.js:28-31`). On Next 16.4 the preview id lives in `preview-props.json`, which `patchOpenNextPreviewProps` (`apps/builder/src/services/build-nextjs.ts:78-121`) makes loadable; `NEXT_PREVIEW_MODE_ID` still comes from the prerender manifest, so M2's e2e must assert a `REVALIDATED` answer on Next 16.4.
7. **Pages Router `res.revalidate`** (`cloudflare/cli/build/patches/plugins/res-revalidate.js:1-5`, `:54`, applied to `pages-api*.runtime.prod.js` and `node/api-resolver.js` for Next ≥ 14.2 at `:57-68`, registered in `cli/build/open-next/createServerBundle.js:146`): OpenNext rewrites Next's self-`fetch` into `getCloudflareContext().env.WORKER_SELF_REFERENCE.fetch(<proto>://<host><path>, { method: "HEAD", headers })`, where `headers` carry `x-prerender-revalidate`. This patch is applied to every build, independent of the open-next config, and the queue override does not cover it. Ploy binds no `WORKER_SELF_REFERENCE` today (no match outside `apps/ui/wrangler.jsonc`), so `res.revalidate` already throws a `TypeError` on Ploy in every mode. **Decision (M2):** under `isr` only, the wrapper defines a non-enumerable `WORKER_SELF_REFERENCE` on `userEnv` whose only member is `fetch`, forwarding to the private `__ployNextSelf` (`PloyDeploymentService` pinned to the same deployment, b2). It accepts only `HEAD` requests carrying `x-prerender-revalidate`, ignores the URL's host (the target is the pinned deployment), and turns errors into a `500` response so `res.revalidate` rejects normally inside the customer's API route instead of escaping. It grants nothing beyond what the facade already holds: a request to the worker's own deployment, under the loop guard and the per-organization cap. `static`, `disabled` and the default stay as today (no binding, `res.revalidate` unsupported; M4 documents this).

### b. Ploy handler

1. **`waitUntil`: works.** The wrapper calls `userWorkerModule.fetch(userRequest, userEnv, ctx)` with the dynamic worker's own `ctx` (`apps/handler/src/serve.ts:3011-3015`); OpenNext's worker puts that `ctx` and `env` into its ALS (`cloudflare/cli/templates/worker.js:17`, `init.js:21-24`), which `getCloudflareContext()` reads (`api/cloudflare-context.js:13-17`). Spike: a workerd 1.20261012.1 parent (the handler's pinned version, `apps/handler/package.json:26`) with a worker loader, `enable_ctx_exports` and `globalOutbound: null` loaded a child that returned `x-nextjs-cache: STALE` and called `ctx.waitUntil(sleep 300 ms → self.fetch(HEAD, x-prerender-revalidate))`. The parent answered in 6 ms; 300 ms later the parent's loopback entrypoint received the HEAD with `props.deploymentId = dep-A`, re-entered the child, got `REVALIDATED`, and recorded completion. The child's plain `fetch()` was refused ("not permitted to access the internet via global functions"). Not yet proven in the real handler: M1 adds a handler e2e.
2. **Self-binding: use `PloyDeploymentService`** (`serve.ts:3085-3132`) with props pinning `targetProjectId`/`targetDeploymentId` to the worker's own deployment, bound as a private `platformEnv` entry next to the existing service bindings (`serve.ts:1637-1652`). It never leaves workerd (`handler.fetch` is called in-process, `:3123`), cannot be retargeted (`scopeDeploymentRequest` strips every `X-Ploy-*`, `dpl` and `x-deployment-id` and forces the pinned ids, `scoped-service.ts:462-496`; the pipeline then resolves exactly that deployment, `serve.ts:3263-3286`), skips access protection as a trusted call (`serve.ts:3413`), keeps the loop guard (`MAX_SERVICE_DEPTH`, `scoped-service.ts:381`) and the per-organization cap (`MAX_IN_FLIGHT_SERVICE_CALLS`, `:388`), and the revalidation runs as its own invocation with its own CPU limit. Rejected alternatives: raw `ctx.exports` on the customer env (spoofable target), an internal HTTP route (leaves workerd and needs a secret), global outbound (forbidden by AGENTS.md).
3. **Private cache access:** reuse `PloyScopedService` (`serve.ts:3030-3051`) with a broker prefix `brokerRuntimePath(org, project, deployment, "nextjs-cache", projectId, "isr")` (`scoped-service.ts:96-105`, `121-148`). The broker's runtime route forces `organizationId`, `projectId` and `sourceDeploymentId` from that path (`apps/broker/src/serve.ts:95-171`, `runtime-scope.ts:1-24`), so customer input never picks the scope. The wrapper closes over both private bindings and exposes one facade on `userEnv` (non-enumerable, so `populateProcessEnv`, which only copies strings, never sees it: `cloudflare/cli/templates/init.js:87-92`). Like every binding it is reachable by customer code in the same isolate, but only for the project's own entries. `disallow_importable_env` stays (`serve.ts:1570`). The flag travels in `ploy-manifest.json` (`apps/builder/src/services/framework-assets.ts:12-28`, read as `BuildManifest`, `apps/handler/src/load.ts:187-199`), so no resolver or DB change is needed. Because `setupNextJsProject` compiles the app's `open-next.config.ts` with the app's own dependencies (`build-nextjs.ts:407-497`), the overrides cannot import `@meetploy/nextjs` (the app may not depend on it); the builder writes them as a sibling file instead.
4. **Broker hot path:** each runtime call does two Postgres lookups before Redis (`apps/broker/src/serve.ts:139-157`). For ISR reads that is two queries per page view, so M1 adds a 10 s in-process memo of a **positive** (organization, project, deployment) check, used only by the read actions `get` and `tags/get`. Writes (`set`, `delete`, `tags/revalidate`, `lock`) keep the per-request check, so a soft-deleted project can at most read its own entries for 10 s more and can never write after deletion.

### c. Handlers (cron, queue, workflow, timer)

`handlers.js` is bundled into the same isolate (`build-nextjs.ts:313-394`, imported by the wrapper at `serve.ts:2761-2763`) and called with the same `userEnv` the wrapper builds before dispatch (`serve.ts:2934-2936`, cron at `:2946-2992`, queue `:2653`, timer `:2744`, workflow `:2701`). So the facade is already on the `env` those handlers receive. Next's own `revalidateTag`/`revalidatePath` throw outside a request (`next/dist/server/web/spec-extension/revalidate.js:100-104`) and OpenNext's `writeTags` needs its ALS (`utils/cache.js:116-121`), so the helpers must write tags through the facade directly. M3 wraps the handler calls in `runWithPloyContext` (today only `fetch` is wrapped, `serve.ts:3013`) so `revalidateTag(tag)` finds the facade through `getPloyContext()` (`packages/nextjs/src/context.ts:101-130`) without an `env` argument. `revalidatePath(path, type?)` must produce Next's implicit tags exactly: `_N_T_` + path without trailing slash, plus `/<type>` when given, plus the `/` ↔ `/index` twin (`revalidate.js:79-98`, `NEXT_CACHE_IMPLICIT_TAG_ID = "_N_T_"`, `next/dist/lib/constants.js:283`). Tags are project-scoped, so a cron tick on the production deployment also revalidates previews and rollback targets of the same project.

### d. Broker Redis

- **Where:** a GCP Memorystore instance, Basic tier, 1 GB, Redis 7.2, one per region (`infra/terraform/redis.tf:1-26`), host published as ConfigMap `redis-config` (`terraform/redis-configmap.tf:9-27`). The broker StatefulSet (1 replica) reads it as `REDIS_HOST` and also as `REDIS_STREAMS_HOST` ("same instance as the cache for now", `k8s/base/ploy-persistence/broker.yaml:103-118`); `db.yaml:94-103` and the API, builder, internal and worker Deployments do the same. There is no Redis StatefulSet.
- **Policy:** `maxmemory-policy volatile-lru`, chosen after `allkeys-lru` evicted streams in the 2026-07-03 incident (`terraform/redis.tf:20-26`). Streams and consumer groups (build logs, live logs, usage, jobs: `packages/cache/src/redis.ts:24-73`) live in db0 with no TTL.
- **Live (read-only, `kubectl exec ploy-broker-0 -- node` with ioredis `INFO`, us-central1):** `used_memory 10.72M` (peak 11.80M), `maxmemory 1073741824` (1.00G), `maxmemory_policy volatile-lru`, `evicted_keys 0`, `db0: keys=2193, expires=786`. `CONFIG GET` is disabled on Memorystore ("unknown command 'config'").
- **Analysis:** under `volatile-lru`, memory pressure evicts only TTL keys and then fails writes with OOM, including stream `XADD`. ISR keys all carry TTLs, so they would be evicted first, together with other platform TTL keys (customer `cache` entries, locks). The risk is therefore not eviction of streams but ISR filling the instance and starving other TTL keys or causing OOM on stream writes. A global ceiling enforced before every write bounds that risk only if the bytes it counts are the bytes Redis really uses (see "Shared-instance safety, corrected" below); quotas and TTLs keep any one project small. A separate logical DB adds no memory isolation (`maxmemory` is instance-wide) but gives a clean keyspace for `INFO keyspace`, `SCAN` and an emergency `FLUSHDB` that cannot touch streams, so ISR uses DB 1 through its own ioredis client (`enableOfflineQueue: false`, `maxRetriesPerRequest: 1`, `commandTimeout: 500`).
- **Enforcement (M1, as revised by the M1 review):** one Lua `set` script per write: reject when the entry exceeds the max size (also checked in Node from `Content-Length` before the body is parsed), purge up to 32 of the project's expired index members, evict to fit the project quota (other deployments' entries first, oldest-written deployment first, then by expiry; the writer's own deployment last; up to 32), then fit the global ceiling by trimming projects over their fair share (below), reject if still over; otherwise `SET … PX ttl`, update the per-project sizes hash, the deployment's expiry `ZSET`, the deployment registry, project byte counter and global byte counter atomically. Each write is charged what it really adds to Redis memory (see "M1 review fixes"). Tag writes go through a second script that counts the tag record in the same quota; a tag that cannot be stored (10,001st tag, over 256 characters, quota, ceiling) raises the project's `staleBefore` marker instead, so a refused tag write does not lose the invalidation. Tag records and that marker carry TTLs, though: if the whole instance reaches `maxmemory`, `volatile-lru` can evict a tag record or the project's `staleBefore` marker and so lose an invalidation. The 70% `used_memory` valve and the 256 MiB ceiling make that unlikely, not impossible.
- **Accounting keys cannot be evicted:** entries, tag records and locks carry TTLs; the accounting keys (per-project bytes counter, sizes hash, expiry `ZSET`, the global counter and the set of projects) carry **none**, so `volatile-lru` never evicts them and admission never runs on an evicted counter. Their size is bounded by the live entries (members are removed when entries are evicted, and purged after they expire by the project's next write or the sweep): the script that removes a project's last tracked member deletes its accounting keys and removes it from the set of projects, and the sweeper does the same for members it finds gone. The pending set `isr:global:pending` also has no TTL; its members carry their expiry as score and it holds at most 1,000. If the global counter is ever missing, the set script rejects writes as `ceiling` until the sweeper recomputes it. Counters can then only over-count (an entry evicted or expired before its purge), and the 5 min sweeper reconciles them, so drift fails safe.

**Shared-instance safety, corrected (review of this plan, https://github.com/meetploy/ploy/pull/776).** The claims above that the ceiling is "25% of maxmemory" and that this alone makes the shared instance safe were wrong. The first accounting charged each entry its value bytes plus a fixed 256 bytes, but real memory was 2.7-10× the counted bytes: 10,000 tags of maximum length were counted as 2.87 MB and used 29.9 MB (10.4×), and 50,000 tiny entries were counted as 12.85 MB and used 34.1 MB (2.66×). A 256 MiB counted ceiling could therefore have meant well over 1 GiB of real memory, past `maxmemory`, causing OOM on stream writes. The shared instance is acceptable only with all of the following, which M1 and M4 implement (details and measurements under "M1 review fixes (round 1)" in M1 below, https://github.com/meetploy/ploy/pull/777):

- **Real accounting.** Short key names (no tag name is stored), and every write is charged the jemalloc size class of each string it stores plus a per-object overhead, page slack for large values and a per-deployment overhead. Measured as charged ÷ real by `apps/broker/src/routes/nextjs-cache-accounting.spec.ts` (real = `used_memory` delta / summed `MEMORY USAGE`): on Redis 7.2.17 (production's version) 1.075 / 1.185 for 10,000 small entries, 1.106 / 1.237 for 10,000 max-length tags and 1.029 / 1.029 for 40 large entries; on 8.0-8.10 between 1.01 and 1.50. It never under-counts on 7.2 or 8.x; the test fails on any under-count and on over-counting beyond 1.5× (2.5× on 8.2+, which stores keys more compactly).
- **The real-memory valve.** The broker samples `INFO memory` at most every 10 s and refuses entry writes (tag writes degrade to the project stale marker) while `used_memory` is above 70% of `maxmemory`, whatever the counters say. It publishes `ploy_nextjs_cache_redis_used_memory_bytes` and `ploy_nextjs_cache_redis_maxmemory_bytes`.
- **Fair share at the ceiling.** The fair share is ceiling ÷ active projects. A project is active while it is in `isr:global:projects` and its deployment registry key `isr:{p}:deps` exists, which also covers entries that have already expired by TTL but have not been purged yet, or while it has a fresh pending registration in `isr:global:pending`; the writer always counts. A project that holds only tag records or its `staleBefore` marker, or nothing, does not count. Near the ceiling, once a write would bring the charged bytes within the headroom of it (the most one entry write can be charged: 1,346,688 B, 1.28 MiB, with the default limits), a project that would end over its fair share is refused as `ceiling` even if its write fits. Below that point every write that fits is stored. An entry write that keeps its writer within its fair share but does not fit trims the projects over their fair share, largest first, one entry at a time while each is still over the share (so a victim ends at most one entry below its share), until the write fits or 256 entries are trimmed; a write the cap stops is refused and registers its writer as pending for 30 s (`NEXTJS_CACHE_PENDING_TTL_MS`, refreshed by each refused retry, at most 1,000 pending projects at once). Only a write that passed the per-write Postgres scope check can register. A pending project counts although it holds nothing yet, so every other project's share shrinks from that write on; a stored write clears the registration. The script that deletes, evicts or purges a project's last tracked member also deletes its registry and removes it from `isr:global:projects`, so a project that deletes its entries and gives up stops counting once its pending registration expires, not at the next sweep. When an entry expires by TTL no script runs: the project keeps its slot and `isr:{p}:deps` until its own next entry or tag write purges the expired member or the sweep does, within 5 minutes. Over-share projects cannot take back with entry writes what a newcomer's refused tries freed. They can with tag writes and `staleBefore` markers, which get no early refusal because a refused tag write marks the whole project stale; each over-share project can claim at most T = `maxTags` (10,000) tag records of at most 512 charged bytes each (a record of at most 98 bytes under a 36-character project id) plus one 352 B marker, about 5.1 MB, less the tags it already holds. Guarantee: an entry write that keeps its writer within its fair share is stored within ⌈(its charge + the sum of T over the over-share projects) ÷ (256 × the smallest victim entry's charge)⌉ tries. Against four over-share projects writing 800 B entries, a 1,000,000 B entry is stored within 4 tries if they write no new tags meanwhile, and within 65 if all four write their full 10,000 tags. This holds while the projects over their share still hold that much above it, no other project within its share uses the freed room first (it is entitled to), and each retry comes within the pending TTL (30 s) of the previous refused try. So no one project can hold the ceiling and a newcomer still gets its share.
- **Circuit breaker.** Five consecutive Redis failures or timeouts open a per-process breaker for 30 s; calls answer a miss without touching Redis.
- **Known limits of the fair share.** None of them affects rendering: a refused write fails open and the page renders as without the cache.
  - **Retries must come within 30 s.** The newcomer guarantee above holds only while each retry comes within `NEXTJS_CACHE_PENDING_TTL_MS` (30 s) of the last refused one; after a longer pause the registration has lapsed and the newcomer starts over.
  - **Expired entries count until purged.** A project whose last entries expired by TTL stays in `isr:global:projects` with its `isr:{p}:deps` key until its own next write purges them or the sweep does, within 5 minutes. Measured in review round 5: with 20 projects that each let one entry expire, the four big projects were refused in 10 of 10 rounds until `sweepNextjsCache` ran.
  - **One small entry counts as a full share.** Any project holding an entry counts once, whatever it holds. In review round 5, 20 projects that each kept one 100 B entry (about 1.6 KB charged) refused the big projects' new keys for as long as those entries lived (1 h minimum TTL), at a cost of one write per project per hour: 0 of 400 refills stored over 45 s. It only applies within the last 1.28 MiB below the ceiling (the headroom, about 0.5% of 256 MiB), where over-share writers are refused early. To spot it (runbook "Operating the ISR cache" in M4): `ploy_nextjs_cache_projects` jumps while `ploy_nextjs_cache_bytes` stays near the ceiling, `ploy_nextjs_cache_operations_total{op="set",outcome="rejected"}` rises (the metric has no reason label), and `nextjs_cache_rejected` logs with `reason: "ceiling"` come from the big projects.
- **Runtime off switch (M4).** A file from a ConfigMap mounted into the broker, polled every 5 s, disables the cache without restarting the broker (which would interrupt every tenant's queues, workflows and crons); re-enabling raises the global `staleBefore` marker so nothing cached before or during the off period is served as fresh.

`REDIS: shared-ok (corrected) — real accounting that never under-counts on Redis 7.2 or 8.x (charged/real 1.03-1.24 on 7.2.17; the original per-write accounting under-counted 2.7-10×), per-project quota 64 MiB (entries + tags, max 10,000 tags), max entry 1 MiB, TTL on every entry, tag and lock (entries clamp(2×revalidate, 1 h, 7 d), tags 30 d, locks 30 s), non-evictable accounting keys, global ISR ceiling 256 MiB of charged bytes with fair share, used_memory valve at 70% of maxmemory, circuit breaker, runtime off switch without broker restart, Lua-enforced in logical DB 1 (DB 0 refused)`

### e. Metrics

- **Existing export:** the broker serves hand-rolled Prometheus text on `:9464/metrics` (`packages/instrumentation/src/platform-metrics.ts:58-118`, `128-200`, started by `initializeInstrumentation`, `index.ts:66-68`; enabled and port declared by `k8s/base/ploy-persistence/kustomization.yaml:17-36`). Labels are deliberately bounded ("Never add unbounded values (IDs, …)", `platform-metrics.ts:7`), and GMP keeps only listed names (`k8s/base/ploy/platform-podmonitoring.yaml:21-24`). Logs go through pino (`@meetploy/logger`) to Cloud Logging. There is no prom-client and OTel is used for traces only.
- **Plan:** per-project size cannot be a Prometheus label. The Lua scripts keep `isr:{<projectId>}:bytes` and a sizes hash, and the sweeper emits one structured log `nextjs_cache_usage { projectId, bytes, entries, quotaBytes }` per project whose usage changed, plus `nextjs_cache_rejected { projectId, reason: size|quota|ceiling, bytes }` on every rejection. Aggregates go to `/metrics`: `ploy_nextjs_cache_bytes` (global counter), `ploy_nextjs_cache_projects`, `ploy_nextjs_cache_operations_total{op,outcome}` with fixed enums. M4 needs an infra PR adding these names to the `platform-podmonitoring.yaml` keep regex; until then they are scraped but dropped.

### M1-M4 as stacked PRs

Each PR targets the previous branch. The existing tests (`apps/builder/src/services/build-nextjs.spec.ts`, `packages/tools/src/ploy-config.spec.ts`, `apps/handler/src/serve.spec.ts`, `apps/handler/src/load.spec.ts`, `examples/nextjs-proxy/static-cache.e2e.ts`, `examples/nextjs-*/build.e2e.ts`) run unchanged in every PR to prove `static`, `disabled` and the default are untouched.

**M1 `feat/nextjs-isr-m1`: broker cache and handler plumbing (dormant until a manifest says `isr`)**

- `apps/broker/src/routes/nextjs-cache.ts` (new): DB 1 client with timeouts, `get`/`set`/`delete`/`tags/get`/`tags/revalidate`/`lock`, body size check before parsing, Lua scripts for quota, ceiling, TTL and counters, fail-open JSON errors (never 5xx for cache misses or rejections).
- `apps/broker/src/routes/nextjs-cache-scripts.ts` (new): the Lua sources and limits (`NEXTJS_CACHE_*` env overrides with the defaults above).
- `apps/broker/src/nextjs-cache-sweeper.ts` (new): counter reconciliation and `nextjs_cache_usage` logs.
- `apps/broker/src/serve.ts`: register the `nextjs-cache` runtime resource type and actions, the read-only scope memo, the route and the sweeper.
- `apps/handler/src/scoped-service.ts`: `nextjsCacheRuntimePath`, an optional `nextjsCache` in `RuntimeScopeConfig` adding the broker prefix.
- `apps/handler/src/load.ts`: `BuildManifest.nextjs?: { cache?: "isr" }`.
- `apps/handler/src/serve.ts`: when the manifest says `isr`, bind `__ployNextCache` (scoped broker) and `__ployNextSelf` (`PloyDeploymentService` pinned to itself) and inject the facade in `generateWrapperCode`.
- `packages/shared/src/nextjs-cache-runtime.ts` (new): the facade (`get`/`set`/`delete`/`tags.get`/`tags.revalidate`/`lock`/`revalidate`), per-call timeouts, fail-open, loaded like the other `__ploy_runtime` modules (`serve.ts:1411`).
- Tests: `apps/broker/src/routes/nextjs-cache.spec.ts` (against the compose Redis on a test DB index: TTL on every entry, tag and lock and none on accounting keys, oversize rejected, quota and ceiling rejected and self-eviction, tag count and length limits counted in the quota, a deleted global counter blocks writes until recomputed, a deleted project's writes refused immediately, project A cannot read, write, purge or lock project B's entries even with a forged body, timeouts fail open), `apps/handler/src/scoped-service.spec.ts` (prefix pinning, forged path rejected), `apps/handler/src/serve.spec.ts` (facade injected only for `isr`, wrapper text unchanged otherwise, nothing raw on `userEnv`, `disallow_importable_env` kept), `packages/shared/src/nextjs-cache-runtime.spec.ts`, and a handler e2e for `waitUntil` plus self-binding in the real handler.

**M2 `feat/nextjs-isr-m2`: builder `cache: isr` and the overrides**

- `packages/tools/src/ploy-config.ts`: accept `isr` (`:1697-1727`); messages for `disabled`/`static` unchanged.
- `packages/shared/src/nextjs-isr-overrides.ts` (new): `incrementalCache` (Redis through the facade, seed fallback through the existing static-assets reader with a seed older than the tag TTL reported stale, GET/HEAD-only reads for `cacheType "cache"`), `tagCache` (`nextMode`, `isStale`, per-request memo, error → "revalidated"), `queue` (returns at once, `ctx.waitUntil`, isolate and Redis dedup keyed by the full URL, self-request).
- `apps/builder/src/services/build-nextjs.ts`: an `isrOpenNextConfig` template appended to the generated-config list (old templates stay recognised), write `.ploy/nextjs-isr-overrides.mjs`, `prepareNextJsStaticCache` keeps the `revalidate` rejection for `static` and skips it for `isr`.
- `apps/builder/src/services/framework-assets.ts` and `apps/builder/src/agent/protocol.ts`: record `nextjs.cache` in `ploy-manifest.json`.
- `apps/handler/src/serve.ts` (`generateWrapperCode`): under `isr` only, the non-enumerable `WORKER_SELF_REFERENCE` facade over `__ployNextSelf` for Pages Router `res.revalidate` (M0 finding a7): `fetch` only, `HEAD` with `x-prerender-revalidate` only, host ignored, errors become a `500` response.
- `examples/nextjs-isr/` (new) with `build.e2e.ts` and `isr.e2e.ts`: time-based window, `revalidateTag` route, a Pages Router page with `revalidate` plus `pages/api/revalidate.ts` calling `res.revalidate` (the next GET is fresh), RSC and HEAD parity, deployment isolation, Redis-down fallback renders 200.
- Tests: `build-nextjs.spec.ts` (new `isr` cases added, existing cases untouched), `ploy-config.spec.ts`, `packages/shared/src/nextjs-isr-overrides.spec.ts`, `apps/handler/src/serve.spec.ts` (`WORKER_SELF_REFERENCE` present and non-enumerable only for `isr`, absent and wrapper text unchanged otherwise, non-`HEAD` or header-less calls refused, a forged host still reaches only the pinned deployment).

**M3 `feat/nextjs-isr-m3`: helpers for handlers**

- `packages/nextjs/src/revalidate.ts` (new) and `packages/nextjs/src/index.ts`: `revalidateTag`, `revalidatePath`.
- `apps/handler/src/serve.ts`: run `scheduled`, `message`, workflow and `timer` calls inside `runWithPloyContext`.
- `packages/emulator/src/services/cron-service.ts` (and the queue/workflow paths): facade stub that logs a no-op.
- `examples/nextjs-isr/worker/index.ts` plus `cron.e2e.ts`: a cron tick revalidates a tag and the next GET is fresh.
- Tests: `packages/nextjs/src/revalidate.spec.ts` (tag derivation matches Next), `serve.spec.ts`.

**M4 `feat/nextjs-isr-m4`: observability and docs**

- `packages/shared/src/nextjs-isr-overrides.ts` and the wrapper: `x-ploy-cache: hit|stale|miss|bypass` and `age`.
- `packages/instrumentation/src/platform-metrics.ts`: register the bounded `ploy_nextjs_cache_*` metrics.
- `apps/docs/content/nextjs/index.mdx` (`:79-112`; state that Pages Router `res.revalidate` works only with `cache: isr`), `packages/cli/docs/index.md` (`:29-34`), `apps/ui/src/content/changelog/…` (new entry).
- Infra follow-up PR (separate repo, `polarlightsllc/infra`): extend the keep regex in `k8s/base/ploy/platform-podmonitoring.yaml:24`.
- Tests: `platform-metrics.spec.ts`, header assertions in `examples/nextjs-isr/isr.e2e.ts`.
