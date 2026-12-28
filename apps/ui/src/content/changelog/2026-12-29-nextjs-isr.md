---
id: "12"
slug: "nextjs-isr"
date: "2026-12-29"
title: "Incremental Static Regeneration for Next.js"
summary: "Next.js apps on Ploy can now cache pages with export const revalidate and refresh them on demand with revalidateTag and revalidatePath, including from cron, queue and workflow handlers. Opt in with nextjs.cache: isr in ploy.yaml."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

A Next.js page with `export const revalidate = 60` either failed the build under `nextjs.cache: static` or rendered on every request, because the build-time cache was read-only. Pages that change every few minutes paid for a full render, and their data fetches, on each view. Next.js apps can now use **incremental static regeneration (ISR)** and on-demand revalidation.

## Turn it on

```yaml title="ploy.yaml"
kind: nextjs
nextjs:
  cache: isr
```

```typescript title="app/pricing/page.tsx"
export const revalidate = 60;
```

Each deployment starts from its build-time prerenders and caches what it renders. Once a page is older than its `revalidate`, the next request gets the cached page while a new one renders in the background. `revalidateTag` and `revalidatePath` from `next/cache` work in route handlers and server actions, and Pages Router `res.revalidate()` works too. No adapter configuration or extra dependency is needed.

## Revalidate from background handlers

Next.js's own helpers only work inside a request. `@meetploy/nextjs` now exports `revalidateTag` and `revalidatePath` for cron, queue, workflow and timer handlers:

```typescript title="worker/index.ts"
import { revalidateTag } from "@meetploy/nextjs";

export default {
  async scheduled(event, env) {
    if (await pricesChanged(env)) await revalidateTag("prices");
  },
} satisfies Ploy;
```

## See what the cache did

| Header                 | Meaning                                                              |
| ---------------------- | -------------------------------------------------------------------- |
| `x-ploy-cache: hit`    | Served from the cache, with `age` in seconds                         |
| `x-ploy-cache: stale`  | Served from the cache while a new version renders in the background  |
| `x-ploy-cache: miss`   | Rendered now and cached for the next request                         |
| `x-ploy-cache: bypass` | Rendered without the cache: non-`GET` requests, draft mode, oversize |

Entries are limited to 1 MiB and each project to 64 MiB. A page that does not fit renders every time, and if the cache is unavailable, pages render as before instead of failing. A revalidation that cannot be recorded answers `503` so you can retry it, rather than leaving stale pages behind. `nextjs.cache: static` and the default behave exactly as they did.

---

**[Next.js page cache docs →](https://docs.meetploy.com/nextjs#page-cache)** | **[Background handlers →](https://docs.meetploy.com/nextjs#background-handlers)**
