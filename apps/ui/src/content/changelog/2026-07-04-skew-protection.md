---
id: "9"
slug: "skew-protection"
date: "2026-07-04"
title: "Skew Protection"
summary: "Requests from an open page now stay on the deployment that served it, so a new deployment going live mid-session no longer causes ChunkLoadError or mismatched API calls. On by default for every project, with zero configuration for Next.js."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

When a new deployment goes live, users who already have your app open are still running the old client bundle. Their next navigation asks for a JavaScript chunk that no longer exists, and they get a `ChunkLoadError` or an API response in a shape the old client doesn't expect. **Skew Protection** pins those follow-up requests to the deployment that served the page.

## How it works

- **Build**: Ploy injects the deployment id. Next.js reads `NEXT_DEPLOYMENT_ID` natively; other frameworks get `PLOY_DEPLOYMENT_ID` and `PLOY_SKEW_PROTECTION` at build time and runtime.
- **Client**: framework-managed requests (static chunks, client navigations, prefetches) carry the id as `?dpl=` or an `x-deployment-id` header.
- **Edge**: Ploy routes a pinned request to that exact deployment if it succeeded, belongs to the same project and branch, and was created in the last 24 hours. Otherwise it returns `404`, which makes the framework reload to the latest version.

Full-page navigations, like a hard refresh or a link opened in a new tab, always get the latest deployment.

## Next.js needs nothing

Pinning is automatic for Next.js. To pin your own client-side `fetch` calls, use `ployFetch`:

```tsx
import { ployFetch } from "@meetploy/nextjs/config";

const res = await ployFetch("/api/profile");
```

For other frameworks and workers, send `PLOY_DEPLOYMENT_ID` yourself:

```ts
await fetch(`/api/data?dpl=${process.env.PLOY_DEPLOYMENT_ID}`);
```

## Opting out

Skew Protection is on by default. To turn it off for a project:

```yaml
kind: nextjs
skew_protection: false
```

---

**[Skew Protection docs →](https://docs.meetploy.com/platform/skew-protection)** | **[Configuration reference →](https://docs.meetploy.com/platform/configuration)**
