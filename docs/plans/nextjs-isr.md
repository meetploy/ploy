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

| Piece                 | Design                                                                                                                                                                                                                                                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| incrementalCache      | Key `nextcache:<projectId>:<buildId>:<cacheType>:<key>`, value JSON `{ value, lastModified }`, binary bodies base64. On a miss, fall back to the build-time prerender in deployment assets (the current static-assets reader), so a new deploy starts warm. TTL = max(2 × largest revalidate, 7 d), refreshed on write. |
| tagCache (`nextMode`) | Key `nexttag:<projectId>:<tag>` → `{ revalidatedAt, stale, expire }`, project-scoped (not build-scoped) so a revalidation also covers a rollback target. Each request batch-reads its tags with one `MGET`. Path revalidation uses Next's implicit `_N_T_/<path>` tags.                                                 |
| queue (SWR)           | Stale hit: serve stale, then `ctx.waitUntil` a HEAD self-request with `x-prerender-revalidate` (OpenNext memory-queue contract). Ploy provides `WORKER_SELF_REFERENCE` as a scoped self-binding to the **same deployment**. Cross-pod dedup with Redis `SET NX PX 30000` on `nextreval:<projectId>:<buildId>:<path>`.   |
| cachePurge            | none in phase 1 (no edge HTML cache)                                                                                                                                                                                                                                                                                    |

- **Multi-instance consistency:** one regional Redis behind the broker, so every handler pod sees a write immediately. There is no per-isolate memory cache beyond OpenNext's per-request tag memo. A future second region needs tag writes fanned out to every region (entries can stay regional).
- **Cold starts:** a hit still needs the isolate (as static hits do today). The gain is skipping render and data fetches. Isolate eviction is unchanged (handler loader budget).
- **Per-deploy keys:** the build id is in every entry key, so a deploy never serves another build's HTML or RSC (this matters for skew protection and `x-nextjs-deployment-id`). Old entries age out by TTL.
- **Limits:** a per-project quota (proposal: 256 MiB and 1 MiB per entry). An oversized entry is not stored (log + `x-ploy-cache: bypass`) and renders every time. Redis `maxmemory-policy` must evict cache keys before queue streams: use a dedicated Redis instance or DB before GA.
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

1. **Broker `nextjs-cache` routes** (`apps/broker/src/routes/`): `get`, `set` (size and quota check), `delete`, `tags/get` (MGET), `tags/revalidate`, `lock`. Scoped by `projectId` + `buildId` from trusted wrapper props, never from the caller.
2. **Handler**: a private binding exposed only to the OpenNext overrides through the `PloyScopedService` loopback (`apps/handler/src/scoped-service.ts`), as AGENTS.md requires (nothing raw on customer `env`). It adds the `WORKER_SELF_REFERENCE` self-binding and a resolver flag (`ResolvedDeployment.nextjsCache`, `apps/handler/src/api.ts:74`).
3. **Builder**: `cache: isr` writes a new generated config whose overrides live in a Ploy module (proposal: `@meetploy/nextjs/opennext` built from `packages/nextjs`). It keeps the build-time cache copy as the seed and skips the `revalidate` rejection for `isr` only.
4. **`@meetploy/nextjs` helpers**: `revalidateTag(tag)` and `revalidatePath(path)` that work outside a Next request (cron, queue, workflow) by writing the tag cache directly. Inside Next, the stock `next/cache` APIs keep working.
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

| #             | Scope                                                                                                                                                                                                                                                                                       | Effort |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| M0            | Spike: run OpenNext memory-queue + KV-style overrides against a stub in the handler; confirm `waitUntil`, the self-fetch with `x-prerender-revalidate` (`NEXT_PREVIEW_MODE_ID` via `patchOpenNextPreviewProps`), and stale serving                                                          | 1-2 d  |
| M1            | Broker `nextjs-cache` routes, quotas, Redis key layout, unit tests; handler private binding through `PloyScopedService`, self-binding, resolver flag                                                                                                                                        | 4-6 d  |
| M2            | Builder `cache: isr` config validation + generated overrides package; seed from assets; `examples/nextjs-isr` e2e (time-based: nonce stable within the window and changes after it; tag: route calls `revalidateTag`, next GET is fresh; RSC and HEAD parity; deploy isolation by build id) | 4-5 d  |
| M3            | `@meetploy/nextjs` `revalidateTag`/`revalidatePath` for handlers, emulator no-op, e2e from a cron tick                                                                                                                                                                                      | 2-3 d  |
| M4            | `x-ploy-cache`/`age`, metrics, docs, changelog; dedicated Redis or DB with eviction policy                                                                                                                                                                                                  | 2-3 d  |
| M5 (optional) | Edge HTML cache in Caddy: shared storer, vary rules, surrogate-key purge from `tags/revalidate`, opt-in flag                                                                                                                                                                                | 1-2 wk |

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
- **Shared Redis:** cache entries share an instance with broker streams and queues. Without a quota and an eviction policy, one app can starve queues. This blocks GA (M4).
- **Isolation:** keys come only from trusted wrapper props. The private binding must not reach customer `env` (`disallow_importable_env` stays).
- **Revalidation storms:** Redis locks dedup across pods. The revalidation timeout (10 s default) counts against the request isolate's CPU limit (`cpuLimitMs`), so check the job limits.
- **Multi-region (future):** tag writes must reach every region's Redis, or move to the primary-region Postgres with a short per-region memo.
- **Inferray specifics to confirm:** that its cron runs in the Next deployment's `handlers.js` rather than a separate project (if separate, a project API endpoint `POST /v1/projects/{id}/nextjs/revalidate` moves into M3), and which data fetches carry tags.
