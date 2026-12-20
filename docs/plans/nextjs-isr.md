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

| Piece                 | Design                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| incrementalCache      | Key `isr:{<projectId>}:e:<h>`, h = a 22-character hash of (deploymentId, cacheType, key) (M1 review: short names keep the real footprint down), in a dedicated logical Redis DB, value JSON `{ value, lastModified }`, binary bodies base64. The entry's tags travel inside `value.meta.headers["x-next-cache-tags"]`, which OpenNext reads back on every `get` before asking the tag cache (M0 finding a2), so no separate tag→entry index is needed. The build scope is the **Ploy deployment id from trusted wrapper props**, not `OPEN_NEXT_BUILD_ID` (M0 finding a4). On a miss, fall back to the build-time prerender in deployment assets (the current static-assets reader), so a new deploy starts warm. TTL = clamp(2 × revalidate, 1 h, 7 d), refreshed on write. **Deliberate deviation:** `revalidate: false` entries also expire after 7 d, so an on-demand-only page renders once more per week even without `revalidateTag`; the bounded TTL is required by the shared-Redis rules. When such an entry expires, the seed is served only if no tag of it was revalidated after the build, and a seed older than the 30 d tag TTL is reported stale, so an expired tag record cannot resurrect pre-revalidation content. |
| tagCache (`nextMode`) | Key `isr:{<projectId>}:t:<hash(tag)>` → `{ revalidatedAt, stale, expire }` (the tag name itself is never stored), project-scoped (not build-scoped) so a revalidation also covers a rollback target. TTL 30 d. Each request batch-reads its tags with one `MGET`, memoised per request in OpenNext's `requestCache`. Path revalidation uses Next's implicit `_N_T_/<path>` tags.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| queue (SWR)           | A Ploy queue override (not OpenNext's `MemoryQueue`, whose `send` awaits the whole render; M0 findings a5 and a6) returns at once and runs `ctx.waitUntil` of: per-isolate dedup, cross-pod dedup with `SET NX PX 30000` on `isr:{<projectId>}:l:<hash(deploymentId, MessageBody.url)>` (the full URL including the query, so `/search?q=a` and `/search?q=b` do not share a lock), then a HEAD self-request with `x-prerender-revalidate` + `x-isr: 1`. The self-request goes through a private `PloyDeploymentService` loopback pinned to the **same deployment** (M0 finding b2), not a `WORKER_SELF_REFERENCE` on `env` (Pages Router `res.revalidate` needs a narrow `WORKER_SELF_REFERENCE` facade over the same loopback, M0 finding a7).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| cachePurge            | none in phase 1 (no edge HTML cache)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

- **Multi-instance consistency:** one regional Redis behind the broker, so every handler pod sees a write immediately. There is no per-isolate memory cache beyond OpenNext's per-request tag memo. A future second region needs tag writes fanned out to every region (entries can stay regional).
- **Cold starts:** a hit still needs the isolate (as static hits do today). The gain is skipping render and data fetches. Isolate eviction is unchanged (handler loader budget).
- **Per-deploy keys:** the deployment id is in every entry key, so a deploy never serves another build's HTML or RSC (this matters for skew protection and `x-nextjs-deployment-id`). Old entries age out by TTL.
- **Limits (corrected by M0 finding d and by the review of this plan):** per-project quota 64 MiB covering entries **and** tag records, 1 MiB per entry, at most 10,000 tag records per project and 256 characters per tag (Next's own limit), a TTL on every entry, tag and lock, and a 256 MiB ceiling for all **charged** ISR bytes on the shared 1 GiB instance, all enforced by Lua scripts. The ceiling only protects the instance if the charged bytes track real memory: the first accounting (value bytes plus a fixed 256 bytes per entry) under-counted real memory 2.7-10×, so the ceiling alone was not a safety bound (see "Shared-instance safety, corrected" in M0 finding d). The logical DB only separates the keyspace; it is not an eviction domain, so safety rests on real accounting, the ceiling with fair share, a real-memory valve, a circuit breaker and a runtime off switch together. An oversized or over-quota entry is not stored (log + `x-ploy-cache: bypass`) and renders every time. No dedicated instance.
- **Fail open:** every override call has its own timeout and swallows errors. A failed entry read is a miss, a failed tag read counts as "revalidated" (so the page renders instead of serving possibly stale content), a failed write or lock is dropped. Nothing reaches a 5xx, except a `revalidateTag`/`revalidatePath` that did not take effect, which answers a retryable 503 (see "M2 review fixes").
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
- **Enforcement (M1, as revised by the M1 review):** one Lua `set` script per write: reject when the entry exceeds the max size (also checked in Node from `Content-Length` before the body is parsed), purge up to 32 of the project's expired index members, evict to fit the project quota (other deployments' entries first, oldest-written deployment first, then by expiry; the writer's own deployment last; up to 32), then fit the global ceiling by trimming projects over their fair share (below), reject if still over; otherwise `SET … PX ttl`, update the per-project sizes hash, the deployment's expiry `ZSET`, the deployment registry, project byte counter and global byte counter atomically. Each write is charged what it really adds to Redis memory (see "M1 review fixes"). Tag writes go through a second script that counts the tag record in the same quota; a tag that cannot be stored (10,001st tag, over 256 characters, quota, ceiling) raises the project's `staleBefore` marker instead, so an invalidation is never lost.
- **Accounting keys cannot be evicted:** entries, tag records and locks carry TTLs; the accounting keys (per-project bytes counter, sizes hash, expiry `ZSET`, the global counter and the set of projects) carry **none**, so `volatile-lru` never evicts them and admission never runs on an evicted counter. Their size is bounded by the live entries (members are removed when entries expire or are evicted), and the sweeper deletes a project's accounting keys once its index is empty. If the global counter is ever missing, the set script rejects writes as `ceiling` until the sweeper recomputes it. Counters can then only over-count (an entry evicted or expired before its purge), and the 5 min sweeper reconciles them, so drift fails safe.

**Shared-instance safety, corrected (review of this plan, https://github.com/meetploy/ploy/pull/776).** The claims above that the ceiling is "25% of maxmemory" and that this alone makes the shared instance safe were wrong. The first accounting charged each entry its value bytes plus a fixed 256 bytes, but real memory was 2.7-10× the counted bytes: 10,000 tags of maximum length were counted as 2.87 MB and used 29.9 MB (10.4×), and 50,000 tiny entries were counted as 12.85 MB and used 34.1 MB (2.66×). A 256 MiB counted ceiling could therefore have meant well over 1 GiB of real memory, past `maxmemory`, causing OOM on stream writes. The shared instance is acceptable only with all of the following, which M1 and M4 implement (details and measurements under "M1 review fixes (round 1)" in M1 below, https://github.com/meetploy/ploy/pull/777):

- **Real accounting.** Short key names (no tag name is stored), and every write is charged the jemalloc size class of each string it stores plus a per-object overhead, page slack for large values and a per-deployment overhead. Measured as charged ÷ real by `apps/broker/src/routes/nextjs-cache-accounting.spec.ts` (real = `used_memory` delta / summed `MEMORY USAGE`): on Redis 7.2.17 (production's version) 1.075 / 1.185 for 10,000 small entries, 1.106 / 1.237 for 10,000 max-length tags and 1.029 / 1.029 for 40 large entries; on 8.0-8.10 between 1.01 and 1.50. It never under-counts on 7.2 or 8.x; the test fails on any under-count and on over-counting beyond 1.5× (2.5× on 8.2+, which stores keys more compactly).
- **The real-memory valve.** The broker samples `INFO memory` at most every 10 s and refuses entry writes (tag writes degrade to the project stale marker) while `used_memory` is above 70% of `maxmemory`, whatever the counters say. It publishes `ploy_nextjs_cache_redis_used_memory_bytes` and `ploy_nextjs_cache_redis_maxmemory_bytes`.
- **Fair share at the ceiling.** At the ceiling, a project over ceiling ÷ active projects is refused and the largest projects are trimmed toward the fair share, so no one project can hold the ceiling.
- **Circuit breaker.** Five consecutive Redis failures or timeouts open a per-process breaker for 30 s; calls answer a miss without touching Redis.
- **Runtime off switch (M4).** A file from a ConfigMap mounted into the broker, polled every 5 s, disables the cache without restarting the broker (which would interrupt every tenant's queues, workflows and crons); re-enabling raises the global `staleBefore` marker so nothing cached before or during the off period is served as fresh.

`REDIS: shared-ok (corrected) — real accounting that never under-counts on Redis 7.2 or 8.x (charged/real 1.03-1.24 on 7.2.17; the original per-write accounting under-counted 2.7-10×), per-project quota 64 MiB (entries + tags, max 10,000 tags), max entry 1 MiB, TTL on every entry, tag and lock (entries clamp(2×revalidate, 1 h, 7 d), tags 30 d, locks 30 s), non-evictable accounting keys, global ISR ceiling 256 MiB of charged bytes with fair share, used_memory valve at 70% of maxmemory, circuit breaker, runtime off switch without broker restart, Lua-enforced in logical DB 1 (DB 0 refused)`

### e. Metrics

- **Existing export:** the broker serves hand-rolled Prometheus text on `:9464/metrics` (`packages/instrumentation/src/platform-metrics.ts:58-118`, `128-200`, started by `initializeInstrumentation`, `index.ts:66-68`; enabled and port declared by `k8s/base/ploy-persistence/kustomization.yaml:17-36`). Labels are deliberately bounded ("Never add unbounded values (IDs, …)", `platform-metrics.ts:7`), and GMP keeps only listed names (`k8s/base/ploy/platform-podmonitoring.yaml:21-24`). Logs go through pino (`@meetploy/logger`) to Cloud Logging. There is no prom-client and OTel is used for traces only.
- **Plan:** per-project size cannot be a Prometheus label. The Lua scripts keep `isr:{<projectId>}:bytes` and a sizes hash, and the sweeper emits one structured log `nextjs_cache_usage { projectId, bytes, entries, quotaBytes }` per project whose usage changed, plus `nextjs_cache_rejected { projectId, reason: size|quota|ceiling|memory|tag_count|tag_length|locks, bytes, degraded? }` on every rejection or degrade, and `nextjs_cache_project_purged` when a deleted project's keys are removed. Aggregates go to `/metrics`: `ploy_nextjs_cache_bytes` (global counter), `ploy_nextjs_cache_projects`, `ploy_nextjs_cache_redis_used_memory_bytes` and `ploy_nextjs_cache_redis_maxmemory_bytes` (the sampled `INFO memory`), `ploy_nextjs_cache_operations_total{op,outcome}` with fixed enums (outcomes include `degraded` and `circuit_open`). M4 needs an infra PR adding these names to the `platform-podmonitoring.yaml` keep regex; until then they are scraped but dropped.

### M1-M4 as stacked PRs

Each PR targets the previous branch. The existing tests (`apps/builder/src/services/build-nextjs.spec.ts`, `packages/tools/src/ploy-config.spec.ts`, `apps/handler/src/serve.spec.ts`, `apps/handler/src/load.spec.ts`, `examples/nextjs-proxy/static-cache.e2e.ts`, `examples/nextjs-*/build.e2e.ts`) run unchanged in every PR to prove `static`, `disabled` and the default are untouched.

**M1 `feat/nextjs-isr-m1`: broker cache and handler plumbing (dormant until a manifest says `isr`)**

- `apps/broker/src/routes/nextjs-cache.ts` (new): DB 1 client with timeouts, `get`/`set`/`delete`/`tags/get`/`tags/revalidate`/`lock`, body size check before parsing, Lua scripts for quota, ceiling, TTL and counters, fail-open JSON errors (never 5xx for cache misses or rejections).
- `apps/broker/src/routes/nextjs-cache-scripts.ts` (new): the Lua sources and limits (`NEXTJS_CACHE_*` env overrides with the defaults above).
- `apps/broker/src/nextjs-cache-sweeper.ts` (new): counter reconciliation and `nextjs_cache_usage` logs.
- `apps/broker/src/serve.ts`: register the `nextjs-cache` runtime resource type and actions, the read-only scope memo, the route and the sweeper. The DB 1 client is created with `lazyConnect` and connects on the first ISR request (bounded by the operation timeout); the sweeper idles until that client is ready, so a broker that serves no `isr` deployment opens no connection and runs no sweep.
- `apps/handler/src/scoped-service.ts`: `nextjsCacheRuntimePath`, an optional `nextjsCache` in `RuntimeScopeConfig` adding the broker prefix.
- `apps/handler/src/load.ts`: `BuildManifest.nextjs?: { cache?: "isr" }`.
- `apps/handler/src/serve.ts`: when the manifest says `isr`, bind `__ployNextCache` (scoped broker) and `__ployNextSelf` (`PloyDeploymentService` pinned to itself) and inject the facade in `generateWrapperCode`.
- `packages/shared/src/nextjs-cache-runtime.ts` (new): the facade (`get`/`set`/`delete`/`tags.get`/`tags.revalidate`/`lock`/`revalidate`), per-call timeouts, fail-open, loaded like the other `__ploy_runtime` modules (`serve.ts:1411`).
- Tests: `apps/broker/src/routes/nextjs-cache.spec.ts` (against the compose Redis on a test DB index: TTL on every entry, tag and lock and none on accounting keys, oversize rejected, quota and ceiling rejected and self-eviction, tag count and length limits counted in the quota, a deleted global counter blocks writes until recomputed, a deleted project's writes refused immediately, project A cannot read, write, purge or lock project B's entries even with a forged body, timeouts fail open), `apps/handler/src/scoped-service.spec.ts` (prefix pinning, forged path rejected), `apps/handler/src/serve.spec.ts` (facade injected only for `isr`, wrapper text unchanged otherwise, nothing raw on `userEnv`, `disallow_importable_env` kept), `packages/shared/src/nextjs-cache-runtime.spec.ts`, and a handler e2e for `waitUntil` plus self-binding in the real handler.

M1 implementation notes (where the code differs from or adds to the bullets above):

- **Own loopback, not a broker prefix.** `runtimeServiceScopes` returns a separate `nextjsCache` scope (service `broker`, the single prefix `nextjsCacheRuntimePath(org, project, deployment)` = `/runtime/<org>/<project>/<deployment>/nextjs-cache/<project>/isr/`), bound as `__ployNextCache`. The ordinary `__ployBroker` scope never gains the prefix, and a deployment without `isr` has no cache binding at all. The broker refuses a path whose resource id is not its own project id or whose name is not `isr`.
- **Self-binding host.** Worker props are fixed at load time and one cached worker serves every host of its deployment, so `__ployNextSelf` targets the fixed host `nextjs-revalidate.ploy.internal`. The runtime resolver ignores a host that resolves to no project and serves the pinned project and deployment ids (`resolveRuntimeDeployment`). A revalidation render therefore sees that host in its request URL; ISR output cannot depend on request headers, so this does not change cached HTML. M2 revisits it if Next needs the public host.
- **Broker route.** `NEXTJS_CACHE_RUNTIME_ROUTE` is registered ahead of the generic runtime route and calls the store directly; there is no unscoped `/nextjs-cache/*` route. The body is bounded at 2 × max entry + 64 KiB (JSON escaping of the value) from `Content-Length` before reading, and while streaming without one; the value itself is checked against the 1 MiB limit before Redis and again in Lua. Each route bounds its whole work at `NEXTJS_CACHE_OPERATION_TIMEOUT_MS` (1.5 s) on top of the 500 ms command timeout. Rejections answer `200 { stored: false, reason }`, an oversized body `413`, and Redis or Postgres failures and timeouts `200 { success: false, error }` with a miss shape.
- **Extra limits.** Rejection reasons are `size | quota | ceiling | tag_count | tag_length | locks`. Locks are additionally bounded per project by a TTL'd window counter (`NEXTJS_CACHE_MAX_LOCKS_PER_WINDOW`, 1,000 per 30 s). A missing project byte counter blocks that project's writes (as `quota`) until the sweeper recomputes it, like the global counter. Tag records are never evicted to make room; only entries are.
- **Lua and cluster mode.** The recompute script reads every project's counter by name, which needs a non-cluster Redis (Memorystore Basic is). Scores use Redis `TIME`, so index expiry and `PX` share one clock. Scripts run by SHA (`EVALSHA`) and fall back to `EVAL` only on `NOSCRIPT`, so a write sends its arguments, not the script.
- **First connect.** A fresh or flushed DB 1 has no global counter, which would refuse every write as `ceiling` until the first sweep. The first ISR request therefore recomputes the global counter right after connecting, inside the operation timeout; later deletions of the counter still block writes until the sweeper recomputes it.
- **Metrics in M1.** The aggregate `ploy_nextjs_cache_operations_total{op,outcome}`, `ploy_nextjs_cache_bytes` and `ploy_nextjs_cache_projects` are registered in `platform-metrics.ts` now (rendered only by a process that recorded them, i.e. the broker), together with the `nextjs_cache_usage` and `nextjs_cache_rejected` logs, so the shared-Redis safety signals exist before any rollout. M4 keeps the infra keep-regex PR.
- **Facade shape** (`NEXTJS_CACHE_RUNTIME_CODE`, `env.__PLOY_NEXT_CACHE`, frozen, non-enumerable, non-writable): `get(key, cacheType?)`, `set(key, value, { cacheType?, revalidate? }) → boolean`, `delete`, `tags.get(tags) → record map | null`, `tags.revalidate(tags) → boolean`, `lock(url) → boolean`, `revalidate(path, headers?) → Response | null` (a `HEAD` to the same deployment, relative paths only). Default timeouts: reads 750 ms, writes 1.5 s, revalidation 10 s.
- **Handler e2e.** `examples/worker-isr-cache` is a plain worker; its `build.e2e.ts` adds `nextjs: { cache: "isr" }` to the built manifest (what the M2 builder will write) and proves, in the real handler and broker, that a request answers before a `ctx.waitUntil` revalidation through `__ployNextSelf` finishes and that the regenerated entry is then served. The e2e harness gained `startBroker` for a project without broker bindings.

M1 review fixes (round 1). The limits (shared Redis, 64 MiB per project, 1 MiB per entry, 10,000 tags, 256 MiB ceiling, TTLs), opt-in and isolation are unchanged.

- **Accounting matches real memory.** Keys are short: entries `isr:{p}:e:<h>` and tags `isr:{p}:t:<h>` with a 22-character hash, so a key name is ~40 bytes and a tag name is never stored. Each entry has a short member (`e:<h>`, `t:<h>`) in the sizes hash and in its sorted set. A write is charged the jemalloc size class of every string it stores (value, key name, and the member twice), plus a per-object constant (`NEXTJS_CACHE_ENTRY_OVERHEAD_BYTES`, 256) for the robj, main and expiry dict entries, hash entry and skiplist node, plus 1/32 of values over 16 KiB for page-level extent slack. A deployment's first entry also pays `NEXTJS_CACHE_DEPLOYMENT_OVERHEAD_BYTES` (1,024) for its index and registry member. Measured by `apps/broker/src/routes/nextjs-cache-accounting.spec.ts` (charged ÷ real, `used_memory` without client buffers after it settles / sum of `MEMORY USAGE` over every key including accounting keys):

  | Workload (3 projects each)    | 7.2.17 (production) | 8.0.1        | 8.4.10        | 8.10.5        | CI `redis:8` (x86) |
  | ----------------------------- | ------------------- | ------------ | ------------- | ------------- | ------------------ |
  | 10,000 small entries          | 1.075 / 1.185       | 1.09 / 1.205 | 1.095 / 1.284 | 1.225 / 1.367 | 1.47 / 1.66        |
  | 10,000 tags of 256 characters | 1.106 / 1.237       | 1.09 / 1.26  | 1.142 / 1.388 | 1.30 / 1.496  | 1.59 / 1.93        |
  | 40 entries of 100-300 KB      | 1.029 / 1.029       | 1.01 / 1.029 | 1.025 / 1.029 | 1.025 / 1.029 | 1.01 / 1.029       |

  The test fails if the counters under-count the summed `MEMORY USAGE` plus the 40 bytes per key it leaves out (expiry entry, bucket slot), or over-count it by more than 1.5×. It applies the same two bounds to the `used_memory` delta whenever that delta is undisturbed; on CI's shared Redis, keys of earlier test files expiring during the run can lower `used_memory`. Redis 8.2 and later store keys more compactly, so charges calibrated so that they never under-count on 7.2 over-count there by up to ~1.9×. That is the safe direction (the quota then holds less real data), so for those versions the test bounds the over-count at 2.5×. If Memorystore moves to 8.2+, recalibrate `NEXTJS_CACHE_ENTRY_OVERHEAD_BYTES` against it. For comparison, the reviewer measured the old layout at 10.4× under-counting for max-length tags and 2.66× for tiny entries. Projects with very few entries use Redis's compact listpack encodings and are over-counted more, which is the safe direction.

- **Fair share at the ceiling.** When a write would pass the global ceiling, the script computes the fair share as ceiling ÷ active projects (the writer included). A writer over its fair share is refused as `ceiling`. Otherwise projects over the fair share are trimmed, largest first, each down to no less than the fair share, within the same 32-eviction budget per write. Four projects at their 64 MiB quota therefore no longer lock out a fifth.
- **Rollover and deleted projects.** Entries are indexed per deployment (`isr:{p}:x:<deployment>`), with a registry `isr:{p}:deps` scored by last write. Own-quota eviction takes other deployments' entries first, oldest-written deployment first, then by expiry. The sweeper also drops a deployment's entries once a more recently written deployment of the same project exists and the old one has not written for `NEXTJS_CACHE_DEPLOYMENT_IDLE_MS` (24 h). The newest deployment and a project's only deployment are never dropped. Recency of writes stands in for "current": a production deployment that only serves cached pages while a preview writes loses its entries after 24 h idle and renders them once more. The sweeper deletes every key of projects that Postgres no longer reports active (deleted, soft-deleted or inactive organization), accounting keys included, in batches of 500. A failed Postgres lookup deletes nothing.
- **No silently lost invalidations.** `isr:{p}:s` is a project-wide `staleBefore` (ms, TTL = tag TTL 30 d, charged once in the quota, never refused, never lowered). A tag write that cannot be stored (tag cap, tag length, quota, ceiling, missing counter, memory valve) raises it to now and answers `{ success: true, stored: false, degraded: "project-stale", reason }`. `get` and `tags/get` return `staleBefore` = max(project marker, global marker `isr:global:stale`). The global marker is set by `markNextjsCacheGloballyStale`, which M4's off switch calls on re-enable. The facade's `tags.revalidate` counts a degrade as done, and the new `read(key)` and `tags.read(tags)` return `{ entry, staleBefore }` and `{ tags, staleBefore }` (also on a miss, so a build-time seed can be checked). **M2 must switch its overrides to `read`/`tags.read` and treat `lastModified < staleBefore` as stale.**
- **DB 0 refused.** `NEXTJS_CACHE_REDIS_DB=0` disables the cache at startup (`nextjs_cache_disabled` error log). The route then answers every call with a miss and never opens a Redis connection; `createNextjsCacheRedis` also throws for DB 0.
- **Circuit breaker.** A per-process breaker opens after 5 consecutive Redis failures or timeouts (`NEXTJS_CACHE_CIRCUIT_FAILURE_THRESHOLD`), or at once when the first connect outlives the operation timeout. While open (30 s, `NEXTJS_CACHE_CIRCUIT_OPEN_MS`), calls answer a miss before the scope check and Redis (`error: "circuit_open"`, outcome `circuit_open`). Then exactly one probe goes through: success closes the breaker, failure reopens it. While the first connect is pending, other requests answer at once (`error: "connecting"`) instead of queueing behind it. Postgres scope-check failures do not count.
- **Real-memory valve.** The broker samples `INFO memory` at most every 10 s (`NEXTJS_CACHE_MEMORY_SAMPLE_MS`, one in flight, cached in-process) and publishes the used and max gauges. While `used_memory` > 70% of `maxmemory` (`NEXTJS_CACHE_MAX_USED_MEMORY_RATIO`), entry writes are refused as `memory`, tag writes degrade to the stale marker, and reads, deletes and locks are unaffected. A Redis without `maxmemory` never refuses.
- **Tests use the production client.** `createNextjsCacheRedis(limits, connection?)` takes the connection for tests. Each of `enableOfflineQueue: false`, `commandTimeout` and `maxRetriesPerRequest: 1` has a test against a fake RESP server, and each test fails when its option is removed (checked by mutation).

**M2 `feat/nextjs-isr-m2`: builder `cache: isr` and the overrides**

- `packages/tools/src/ploy-config.ts`: accept `isr` (`:1697-1727`); messages for `disabled`/`static` unchanged.
- `packages/shared/src/nextjs-isr-overrides.ts` (new): `incrementalCache` (Redis through the facade, seed fallback through the existing static-assets reader with a seed older than the tag TTL reported stale, GET/HEAD-only reads for `cacheType "cache"`), `tagCache` (`nextMode`, `isStale`, per-request memo, error → "revalidated"), `queue` (returns at once, `ctx.waitUntil`, isolate and Redis dedup keyed by the full URL, self-request).
- `apps/builder/src/services/build-nextjs.ts`: an `isrOpenNextConfig` template appended to the generated-config list (old templates stay recognised), write `.ploy/nextjs-isr-overrides.mjs`, `prepareNextJsStaticCache` keeps the `revalidate` rejection for `static` and skips it for `isr`.
- `apps/builder/src/services/framework-assets.ts` and `apps/builder/src/agent/protocol.ts`: record `nextjs.cache` in `ploy-manifest.json`.
- `apps/handler/src/serve.ts` (`generateWrapperCode`): under `isr` only, the non-enumerable `WORKER_SELF_REFERENCE` facade over `__ployNextSelf` for Pages Router `res.revalidate` (M0 finding a7): `fetch` only, `HEAD` with `x-prerender-revalidate` only, host ignored, errors become a `500` response.
- `examples/nextjs-isr/` (new) with `build.e2e.ts` and `isr.e2e.ts`: time-based window, `revalidateTag` route, a Pages Router page with `revalidate` plus `pages/api/revalidate.ts` calling `res.revalidate` (the next GET is fresh), RSC and HEAD parity, deployment isolation, Redis-down fallback renders 200.
- Tests: `build-nextjs.spec.ts` (new `isr` cases added, existing cases untouched), `ploy-config.spec.ts`, `packages/shared/src/nextjs-isr-overrides.spec.ts`, `apps/handler/src/serve.spec.ts` (`WORKER_SELF_REFERENCE` present and non-enumerable only for `isr`, absent and wrapper text unchanged otherwise, non-`HEAD` or header-less calls refused, a forged host still reaches only the pinned deployment).

M2 implementation notes (where the code differs from or adds to the bullets above):

- **`x-ploy-cache` and `age` moved into M2** (requested for this milestone; M4 keeps metrics and docs). The facade gained an `observe` option and a non-enumerable `report(event)`: the overrides report the served entry's `lastModified` and any bypass, the facade itself reports failed calls and rejected writes, and the wrapper labels the response from `x-opennext-cache`/`x-nextjs-cache` (`HIT`/`STALE`/`MISS`, `REVALIDATED` → `miss`). Unsafe methods, draft mode (`__prerender_bypass`, `__next_preview_data`), revalidation renders, cache failures and rejected writes answer `bypass`; responses the cache never saw (assets, dynamic routes) get no label. `report` only labels the caller's own response, so it grants nothing.
- **The handler's `x-ploy-*` response filter** strips every application `x-ploy-*` header. It now lets `x-ploy-cache` through only when the deployment's manifest says `isr`; the `isr` wrapper drops any value the app set itself before labelling. Every other deployment strips it as before.
- **`WORKER_SELF_REFERENCE`** is built over the facade's `revalidate` (same pinned self-binding, timeout and relative-path check). Refused calls answer `403`, failures `500`. Through the M1 fixed self host, Pages Router `res.revalidate` answers `REVALIDATED` on Next 16.4.5 (asserted in `examples/nextjs-isr/build.e2e.ts`), so the host did not need revisiting.
- **Overrides details.** Writes of `cacheType "cache"` are also skipped for non-`GET`/`HEAD` requests, so a `POST` render is never stored. The 1 MiB entry limit is checked before calling the broker; a key whose write was refused (size, quota, ceiling or error) is remembered per isolate for 60 s so its next miss is labelled `bypass`. A seed older than the 30 d tag TTL is reported stale when it has a numeric `revalidate` and as a miss when it only revalidates on demand (`revalidate: false` cannot be expressed as stale). Without the facade (e.g. a manifest without the flag) the overrides serve seeds read-only. Background revalidations accept only same-deployment paths (`/…`, not `//…`).
- **Type declarations.** The builder also writes `.ploy/nextjs-isr-overrides.d.mts`, so an app whose `tsconfig` includes `open-next.config.ts` still type-checks under `strict`.
- **Manifest.** `ploy-manifest.json` gains `nextjs: { cache: "isr" }` only for `isr`; every other build writes the manifest it wrote before. `apps/builder/src/agent/protocol.ts` needed no change: the manifest travels inside the build's `output` artifact, the result's `ployConfig` record already carries `nextjs.cache`, and the controller re-validates it with `validatePloyConfig`, which now accepts `isr`.
- **Config validation message.** The invalid-value message keeps the old text and appends the new value: `must be 'disabled' or 'static' (read-only prerenders, no ISR), or 'isr' (incremental static regeneration)`.
- **Proof that the other modes are unchanged.** `build-nextjs.spec.ts` pins the generated `open-next.config.ts` for the default, `disabled` and `static` as file snapshots (`apps/builder/src/services/__snapshots__/open-next-config-*.ts.snap`), checked byte for byte against the templates on `origin/main` (`3023d901`) when they were written. M1's non-`isr` wrapper snapshots are unchanged. M1's `isr`-only wrapper test now expects the M2 lines (import, observer, facade, `WORKER_SELF_REFERENCE`, labelled return).
- **Example.** `examples/nextjs-isr`: `/time` (`revalidate = 60`, shortened by `ISR_REVALIDATE_SECONDS` through a cached read, because a segment's `revalidate` must be a literal), `/time/[zone]` (no prerenders, so a first request is a real `MISS`; `/time` itself starts as a seed hit), `/prices` (data cached with `unstable_cache` and tag `prices` rather than an outbound `fetch`, which would make the e2e depend on the network), `/static`, `/pages-isr`, `POST /api/revalidate` (`revalidateTag("prices", { expire: 0 })`) and `POST /api/revalidate-pages` (`res.revalidate`; the Pages Router route cannot also live at `/api/revalidate`, which the App Router route owns). Both routes need `x-revalidate-secret` equal to `REVALIDATE_SECRET`.
- **E2E harness.** `createE2EContext` accepts `brokerEnv`; `isr.e2e.ts` points the broker at a local TCP proxy in front of Redis and closes it to simulate the outage, so the shared Redis is never stopped. Each run uses fresh deployment ids, so earlier runs' entries cannot turn a `MISS` into a `HIT`.

M2 review fixes (round 1). Opt-in, isolation and the limits are unchanged.

- **A failed tag write is never a silent success.** The facade gained `tags.write(tags) → { ok, degraded?, reason? }` (`tags.revalidate` is `(await write()).ok`). `ok` is true for a stored write and for a `degraded: "project-stale"` reply, which the overrides log. Anything else (broker unreachable or timed out, `circuit_open`, `connecting`, `disabled`, a rejection without a degrade, no facade) makes the overrides' `writeTags` throw `PloyIsrRevalidateError` with the reason.
- **How Next 16.4.5 / OpenNext 4.1.9 propagate it:** they don't. `revalidateTag`/`revalidatePath` only queue the tag (`next/dist/server/web/spec-extension/revalidate.js`); a route handler applies the queue after it returned, as `pendingWaitUntil` (`app-route/module.js` `resolvePendingRevalidations`), and a server action awaits it before its re-render (`action-handler.js:977`) or hands it to `waitUntil`. In every path OpenNext's `Cache.revalidateTag` catches and logs the error (`aws/dist/adapters/cache.js:431`, `Failed to revalidate tag`). So the error alone cannot fail the request. **Decision:** the facade reports every tag write to the request's observer, and the `isr` wrapper (`settleNextjsCacheRevalidations`, `serve.ts` `generateWrapperCode`) awaits them after the app answered (each is bounded by the facade's 1.5 s write timeout) and, if one did not take effect, replaces the response with `503` (`retry-after: 1`, `cache-control: no-store`, `x-ploy-cache: bypass`, text body naming the reason) and logs `console.error` to the deployment's logs. The tag writes start within microtasks of the handler returning, long before OpenNext hands back the response, so a route handler (`POST /api/revalidate`) and a no-JavaScript server action form both answer 503 with Redis down (`examples/nextjs-isr/isr.e2e.ts`). A tag write started after the wrapper has the response (none in Next 16.4.5 that we found) would only be logged (OpenNext's error log and the facade's warning). This is a deliberate exception to "never a 5xx": rendering still fails open, but an invalidation the caller believes happened and that would later serve stale content as fresh must fail loudly so it can be retried.
- **`staleBefore` is applied.** `incrementalCache.get` reads through `facade.read` (falls back to `get` with no marker). An entry, or a build-time seed, whose `lastModified` is before the returned `staleBefore` (max of the project and global markers) is never a fresh hit: a page with a numeric `revalidate` is reported stale (served once, regenerated in the background, using OpenNext's `getStaleLastModified` arithmetic), and everything else (on-demand pages, `fetch`/`unstable_cache` data, `"use cache"` entries) is a miss, so it renders or refetches now. Data entries are misses rather than stale so a regeneration triggered by the marker never bakes the old data into the new page. This covers the tag-cap/quota/ceiling degrade and the M4 re-enable marker. `examples/nextjs-isr/tag-cap.e2e.ts` runs a broker with `NEXTJS_CACHE_MAX_TAGS=1`: after one filler tag, `revalidateTag("prices")` answers 200 (degraded) and the next `GET /prices` renders a new nonce.
- **Clock note:** `staleBefore` is Redis `TIME`, `lastModified` is the handler pod's clock. A pod clock ahead of Redis by more than the gap between a write and a marker could keep that one entry fresh; GKE nodes are NTP-synced (low ms), and the marker is only raised on degrade or re-enable.
- **Example.** `POST /api/revalidate` accepts `?tag=<name>` (`[a-z0-9-]{1,64}`, default `prices`), used by the tag-cap e2e; `/actions` is a server action form that revalidates `prices`.

**M3 `feat/nextjs-isr-m3`: helpers for handlers**

- `packages/nextjs/src/revalidate.ts` (new) and `packages/nextjs/src/index.ts`: `revalidateTag`, `revalidatePath`.
- `apps/handler/src/serve.ts`: run `scheduled`, `message`, workflow and `timer` calls inside `runWithPloyContext`.
- `packages/emulator/src/services/cron-service.ts` (and the queue/workflow paths): facade stub that logs a no-op.
- `examples/nextjs-isr/worker/index.ts` plus `cron.e2e.ts`: a cron tick revalidates a tag and the next GET is fresh.
- Tests: `packages/nextjs/src/revalidate.spec.ts` (tag derivation matches Next), `serve.spec.ts`.

M3 implementation notes (where the code differs from or adds to the bullets above):

- **Helpers.** `revalidateTag(tag)` and `revalidatePath(path, type?)` follow the M2 tag-write contract (`tags.write`, "M2 review fixes"): they resolve to `true` once the invalidation took effect, which includes a `degraded: "project-stale"` reply (logged as a warning), and to `false` otherwise (broker unreachable or timed out, `circuit_open`, `connecting`, `disabled`, a rejection without a degrade). A handler has no response the wrapper could turn into a 503, so a failure is logged with `console.error` (`… was not applied, retry it: <reason>`) in the deployment's logs and never thrown; the caller should retry on `false`, as `examples/nextjs-isr/worker/index.ts` does by keeping the old hash. They throw only for invalid input: an empty tag, a tag (or derived path tag) over 256 characters after Next's `encodeHeaderSafe`, or a `type` other than `layout`/`page`. Tags are encoded with Next's `encodeHeaderSafe` so they match the tags stored on cached pages. `revalidate.spec.ts` checks the derivation against Next 16.4.5's own `revalidatePath`, run inside a minimal work store, for `/`, `/index`, `/a/`, `/a/b`, `/a/b/`, a dynamic path and a non-ASCII path, each without a type and with `page` and `layout`.
- **Semantics.** The helpers send plain tag names, so the broker stamps `revalidatedAt` with its own clock and the next request renders fresh, like `revalidateTag(tag, { expire: 0 })` inside Next. Cache-life profiles (stale-while-revalidate for tags) are not offered from handlers.
- **Handler context only under `isr` (deviation).** The wrapper runs the `scheduled`, queue `message`, workflow (`executeWorkflow`) and `timer` calls inside `runWithPloyContext` only when the manifest says `isr`. Wrapping them for every deployment would change the non-`isr` wrapper text that the M1 snapshots pin, and rule 1 requires the handler to behave exactly as before for `static`, `disabled` and the default. So in those deployments `getPloyContext()` inside a handler still throws as it always did, and the helpers there warn once ("only available to deployments built with `nextjs.cache: isr`") and return `false`.
- **`ploy dev` needs no facade stub (deviation).** In `ploy dev`, the emulator's deliveries to a Next.js app (`packages/emulator/src/services/cron-service.ts` and the queue, workflow and timer processors) go to the app's `/ploy-handler` route (`packages/cli/src/workspace-dev.ts:373-378`, `packages/nextjs/src/handler.ts`), which runs the handlers with `getPloyContext()`'s dev context that both `initPloyForDev` implementations set as `__PLOY_DEV_CONTEXT__` (`packages/nextjs/src/dev.ts`, `packages/emulator/src/nextjs-dev.ts`). The helpers recognise that context, log `[ploy dev] revalidateTag("…") is a no-op in ploy dev: next dev keeps its own cache` on every call and return `false`, so `packages/emulator` is unchanged.
- **M2 follow-up: lock release.** The regeneration lock now stores an owner token the broker generates (`lock` answers `{ acquired: true, token }`). The facade keeps the token internally and gained a non-enumerable `unlock(url)`; the overrides' queue calls it when the background revalidation finishes, failed or not. The broker's `unlock` action deletes the lock in Lua only while it still holds that token, so a holder whose lock expired and was taken over cannot release the new holder's, and another project cannot release it at all (its path scope resolves to its own key). The 30 s TTL stays as the crash fallback. Pages with `revalidate` under 30 s therefore regenerate once per window instead of at most every 30 s. `ploy_nextjs_cache_operations_total` gained the bounded `op="unlock"` label.
- **Example.** `examples/nextjs-isr` gained a `MODELS` cache binding, a `REFRESH_PRICES` cron, `PUT /api/models` (same secret as the revalidation routes) and `worker/index.ts`, whose `scheduled` handler hashes the model list and calls `revalidateTag("prices")` when the hash changed, storing the new hash only once that succeeded. The example also needs `esbuild` as a dev dependency, like `examples/nextjs-cron`, because the builder bundles `worker/index.ts` with the app's own `esbuild`. `cron.e2e.ts` triggers the cron through the handler's private ingress (as `examples/nextjs-cron/build.e2e.ts` does) and covers the cross-project case.
- **Docs follow-up for M4.** The accepted M2 invalid-value message for `nextjs.cache` names `isr`; M4's docs must list `isr` as a valid value and document these helpers.

**M4 `feat/nextjs-isr-m4`: observability and docs**

- `x-ploy-cache: hit|stale|miss|bypass` and `age`: shipped in M2 (see the M2 notes); M4 documents them.
- `packages/instrumentation/src/platform-metrics.ts`: register the bounded `ploy_nextjs_cache_*` metrics.
- `apps/docs/content/nextjs/index.mdx` (`:79-112`; state that Pages Router `res.revalidate` works only with `cache: isr`), `packages/cli/docs/index.md` (`:29-34`), `apps/ui/src/content/changelog/…` (new entry).
- Infra follow-up PR (separate repo, `polarlightsllc/infra`): extend the keep regex in `k8s/base/ploy/platform-podmonitoring.yaml:24`.
- Tests: `platform-metrics.spec.ts`, header assertions in `examples/nextjs-isr/isr.e2e.ts`.

M4 implementation notes (where the code differs from or adds to the bullets above):

- **Metrics were already registered in M1**, so M4 adds no new names. `platform-metrics.spec.ts` now also checks that all three series carry `HELP`/`TYPE` lines with the right type and that `operations_total` never exceeds ops × outcomes series.
- **Emergency off switch (addition).** M1 had none: every `NEXTJS_CACHE_*` limit ignores values below 1 (so a typo cannot lift a limit), which means `NEXTJS_CACHE_GLOBAL_CEILING_BYTES=0` silently keeps 256 MiB, and a ceiling of 1 byte would refuse writes but keep serving reads. The broker now reads `NEXTJS_CACHE_DISABLED` (`true` or `1`, `nextjsCacheDisabled` in `nextjs-cache-scripts.ts`); when set, the `nextjs-cache` route answers every action with the existing fail-open shape (`{ success: false, error: "disabled", … }`) before reading the body, checking the scope or connecting to Redis, and counts it as `outcome="disabled"`. The facade treats that like a Redis outage, which M2's e2e already proves renders 200 with `x-ploy-cache: bypass`. Covered in `nextjs-cache.spec.ts`.
- **Header assertions** per state (`miss`, `hit` with `age`, `stale` with `age`, `bypass` for `POST` and draft mode, no `age` on `miss`/`bypass`) are in `isr.e2e.ts`; `build.e2e.ts` keeps its M2 assertions.
- **Infra PR:** https://github.com/polarlightsllc/infra/pull/1857 extends the keep regex in `k8s/base/ploy/platform-podmonitoring.yaml` (the broker's scrape target; `ploy-persistence/kustomization.yaml` only adds the port) and its offline test.

## Operating the ISR cache

### Signals

| Signal                                                 | Where                                                                                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ploy_nextjs_cache_bytes`                              | `/metrics` on the broker (`:9464`), GMP via `ploy-platform`. Bytes accounted to all ISR entries and tags (value + 256 B overhead each); compare with the 256 MiB ceiling. Updated by the sweeper every 5 min and on first connect |
| `ploy_nextjs_cache_projects`                           | Same. Projects that hold ISR keys                                                                                                                                                           |
| `ploy_nextjs_cache_operations_total{op,outcome}`       | Same. `op` get, set, delete, tags_get, tags_revalidate, lock, unlock; `outcome` hit, miss, ok, stored, rejected, acquired, busy, error, disabled. A rising `error` share means Redis or Postgres trouble; `rejected` means limits |
| `nextjs_cache_usage { projectId, bytes, entries, tags, quotaBytes }` | Broker log (INFO), once per sweep for each project whose usage changed, and once with zeros when a project's keys are gone                                                       |
| `nextjs_cache_rejected { projectId, deploymentId, operation, reason, bytes }` | Broker log (WARNING) on every refused write; `reason` is size, quota, ceiling, tag_count, tag_length or locks                                                              |

The metrics only appear once the broker has served an ISR request (a broker without `isr` deployments exports none), and only after the infra keep-regex PR is applied.

Cloud Logging queries (project `polar-lights-llc`, namespace `default`):

```text
resource.type="k8s_container"
resource.labels.namespace_name="default"
labels."k8s-pod/app"="ploy-broker"
jsonPayload.event="nextjs_cache_usage"
```

```text
resource.type="k8s_container"
resource.labels.namespace_name="default"
labels."k8s-pod/app"="ploy-broker"
jsonPayload.event="nextjs_cache_rejected"
```

Add `jsonPayload.projectId="<id>"` for one project, `jsonPayload.reason="ceiling"` for platform pressure, or `jsonPayload.bytes>=50000000` on the usage log for projects near the 64 MiB quota. Cache failures that fail open log `Next.js cache operation failed open` (WARNING, with `projectId`, `operation`, `error`) and failed sweeps `Next.js cache sweep failed`.

### Limits and their overrides

Set on the broker StatefulSet; malformed or out-of-range values keep the default.

| Env                                  | Default                | Meaning                                                     |
| ------------------------------------ | ---------------------- | ----------------------------------------------------------- |
| `NEXTJS_CACHE_DISABLED`              | unset                  | `true`/`1`: off switch (below)                              |
| `NEXTJS_CACHE_PROJECT_QUOTA_BYTES`   | 67108864 (64 MiB)      | entries + tag records per project                           |
| `NEXTJS_CACHE_MAX_ENTRY_BYTES`       | 1048576 (1 MiB)        | largest stored value                                        |
| `NEXTJS_CACHE_GLOBAL_CEILING_BYTES`  | 268435456 (256 MiB)    | all ISR bytes; writes past it are refused as `ceiling`      |
| `NEXTJS_CACHE_MAX_TAGS`              | 10000                  | tag records per project                                     |
| `NEXTJS_CACHE_MAX_TAG_LENGTH`        | 256                    | characters per tag                                          |
| `NEXTJS_CACHE_MAX_TAGS_PER_REQUEST`  | 512                    | tags read or revalidated in one call                        |
| `NEXTJS_CACHE_MAX_KEY_LENGTH`        | 8192                   | cache key or lock URL, before hashing                       |
| `NEXTJS_CACHE_MIN_ENTRY_TTL_MS`      | 3600000 (1 h)          | entry TTL = clamp(2 × revalidate, min, max)                 |
| `NEXTJS_CACHE_MAX_ENTRY_TTL_MS`      | 604800000 (7 d)        | also the TTL of entries without `revalidate`                |
| `NEXTJS_CACHE_TAG_TTL_MS`            | 2592000000 (30 d)      | tag records                                                 |
| `NEXTJS_CACHE_LOCK_TTL_MS`           | 30000                  | regeneration locks                                          |
| `NEXTJS_CACHE_MAX_LOCKS_PER_WINDOW`  | 1000                   | locks per project per lock TTL window                       |
| `NEXTJS_CACHE_ENTRY_OVERHEAD_BYTES`  | 256                    | accounted per entry or tag on top of its value              |
| `NEXTJS_CACHE_PURGE_LIMIT`           | 32                     | expired index members a write purges                        |
| `NEXTJS_CACHE_EVICT_LIMIT`           | 32                     | own entries a write may evict to fit the quota              |
| `NEXTJS_CACHE_REDIS_DB`              | 1                      | logical DB of every ISR key                                 |
| `NEXTJS_CACHE_COMMAND_TIMEOUT_MS`    | 500                    | per Redis command                                           |
| `NEXTJS_CACHE_OPERATION_TIMEOUT_MS`  | 1500                   | whole route                                                 |
| `NEXTJS_CACHE_SCOPE_MEMO_MS`         | 10000                  | positive scope check memo for reads                         |
| `NEXTJS_CACHE_SWEEP_INTERVAL_MS`     | 300000 (5 min)         | sweeper and usage logs                                      |

Limits can only be tightened to 1 or more (0 is ignored, except for `NEXTJS_CACHE_REDIS_DB` and the purge/evict limits), so they cannot be used as an off switch.

### Emergency off switch

Without a Ploy deploy, turn the cache off for every project at once:

```bash
kubectl set env statefulset/ploy-broker NEXTJS_CACHE_DISABLED=true
kubectl rollout status statefulset/ploy-broker
```

This restarts the single broker replica (queues and workflows pause for the restart, as on any broker rollout). Afterwards every ISR read is a miss, every write and revalidation is refused, and no Redis connection is opened, so `isr` apps render on every request with `x-ploy-cache: bypass`, serving build-time prerenders where the page has one. Watch `ploy_nextjs_cache_operations_total{outcome="disabled"}`. `./apply` resets the StatefulSet's env, so commit the variable to `infra` if the switch must survive the next infra deploy, and remove it (`kubectl set env statefulset/ploy-broker NEXTJS_CACHE_DISABLED-`) to turn the cache back on.

To also free the memory, flush only the ISR database from the broker pod (never DB 0, which holds streams and queues):

```bash
kubectl exec ploy-broker-0 -- node -e 'const R=require("ioredis");const r=new R({host:process.env.REDIS_HOST,port:Number(process.env.REDIS_PORT||6379),db:1});r.flushdb().then(x=>{console.log(x);r.quit()})'
```

With the cache still enabled, a flush leaves the global counter missing, so writes are refused as `ceiling` until the next sweep (at most 5 min) recomputes it; reads just miss.

### Rollback

1. **One app:** remove `nextjs.cache: isr` (or set `static`/`disabled`) and redeploy. The new deployment gets no cache binding; its old entries expire by TTL (at most 7 d, tags 30 d).
2. **All apps, now:** the off switch above.
3. **The code:** reverting the Ploy release is safe for running deployments. An older handler ignores the manifest flag and binds no facade, and the generated overrides then serve build-time prerenders read-only. An older builder rejects `nextjs.cache: isr`, so `isr` projects cannot build until they drop the setting.
4. **Metrics:** reverting the infra keep-regex PR only drops the series; nothing depends on them yet.
