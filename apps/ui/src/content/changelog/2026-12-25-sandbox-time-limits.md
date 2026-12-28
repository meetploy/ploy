---
id: "9"
slug: "sandbox-time-limits"
date: "2026-12-25"
title: "Sandbox Time Limits Are No Longer Ignored"
summary: "A time limit you set on a sandbox with ttlSeconds is now always sent. If you host Ploy yourself with Docker, which cannot enforce it, these calls fail with status 400 instead of ignoring the limit."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

A worker can cap how long a sandbox may live. Where the limit could not be enforced, Ploy dropped it without an error, and the sandbox ran without the cap you asked for. **Sandbox time limits** are now always sent, and a limit that cannot be enforced is refused.

## If you host Ploy yourself with Docker

Docker is the default sandbox provider for self-hosted Ploy, and it cannot enforce a sandbox lifetime. Calls through a client created with `ttlSeconds` now fail with status `400`:

```typescript
const sandbox = env.SANDBOX.get("job-42", { ttlSeconds: 1800 });
await sandbox.exec("pnpm test"); // 400 on Docker, was ignored before
```

Before you upgrade, remove `ttlSeconds` from your workers, or [switch to Boat](https://docs.meetploy.com/self-host#sandbox-provider), which needs a paid Boat plan and an API key.

| Call                          | On Docker, before     | On Docker, now         |
| ----------------------------- | --------------------- | ---------------------- |
| Calls with `ttlSeconds`       | Ran without the limit | Fail with status `400` |
| Calls without `ttlSeconds`    | Work                  | Work                   |
| `inspect` and `destroy`       | Work                  | Work                   |
| Any call in local development | Limit not enforced    | Limit not enforced     |

## On hosted Ploy

Time limits work as before. `env.SANDBOX.capabilities.launchTtlSeconds` tells a worker whether the limit is enforced. A worker that could not find out, because the sandbox service was restarting, now asks again instead of keeping that answer.

---

**[Sandbox docs →](https://docs.meetploy.com/sandboxes)** | **[Self-hosting guide →](https://docs.meetploy.com/self-host#sandbox-provider)**
