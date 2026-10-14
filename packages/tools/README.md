# @meetploy/tools

Internal utilities for Ploy that run exclusively in Node.js environments.

## Purpose

This package contains utilities with heavier dependencies that are used internally by Ploy services. These utilities are NOT compatible with Cloudflare workerd or other edge runtimes.

## Guidelines

- Can use Node.js-specific APIs freely
- Can include packages with complex dependencies
- Should NOT be imported by code that runs in workerd (e.g., `apps/handler`)

## What belongs here

- File system operations
- YAML parsing (`ploy-config`)
- Complex parsing and validation
- Build tools and utilities

## What does NOT belong here

- Utilities needed by edge runtime code (use `@meetploy/shared`)
- Types and interfaces only (use `@meetploy/shared`)

For lightweight utilities that need to work in all environments including workerd, use `@meetploy/shared` instead.

## Handler pod affinity (`handler-affinity.ts`)

`handlerInternalFetch(host, path, init)` is how the broker and the API call the handler's internal socket (cron triggers, queue deliveries, timer fires, workflow steps). It mirrors the edge proxy's `lb_policy spread X-Shard-Key` routing — resolve the headless Service's A records, rendezvous-hash `xxhash64("<ip>:<edge port>" + host)` and take the highest score — so internal work lands on the pod that already serves the deployment's public traffic instead of a random ClusterIP pick. The caller's own `init` (headers, body, signal) is sent unchanged; the pod choice only changes the dialled address.

| Env var                 | Default                 | Meaning                                                                                                                               |
| ----------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `HANDLER_URL`           | `http://localhost:8081` | ClusterIP/fallback base URL. Used alone when affinity is off, when DNS fails or returns no pods, and after both ranked pods refuse.   |
| `HANDLER_HEADLESS_HOST` | unset (affinity off)    | Headless Service name whose A records are the ready handler pods, e.g. `ploy-handler-headless.default.svc.cluster.local`. Cached 1 s. |
| `HANDLER_EDGE_PORT`     | `8080`                  | Port the edge dials; part of the hash key, so it must match the proxy's `dynamic a { port }`.                                         |
| `HANDLER_INTERNAL_PORT` | `8081`                  | Handler internal socket dialled on the chosen pod IP.                                                                                 |
| `CUSTOM_DOMAIN`         | `ploy.localtest.me`     | Suffix appended to a bare project slug to form the canonical public host that the edge hashes.                                        |

Local development and docker compose leave `HANDLER_HEADLESS_HOST` unset, so every call goes straight to `HANDLER_URL` as before.
