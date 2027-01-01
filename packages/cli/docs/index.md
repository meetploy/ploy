# Ploy agent guide

This guide describes the Ploy version installed with this CLI. Prefer it and the installed `@meetploy/*` package types over patterns remembered from other serverless platforms or older Ploy releases.

## Project configuration

Every Ploy project is configured by `ploy.yaml`. Keep runtime bindings, compatibility settings, build commands, output paths, and project kind there. Do not introduce provider-specific configuration or dependencies when a Ploy package or `ploy.yaml` field provides the capability.

Common project kinds are `worker`, `dynamic`, `static`, and `nextjs`. A repository containing multiple `ploy.yaml` files is treated as a workspace; `ploy-workspace.yaml` may configure workspace-wide discovery and development settings.

Run `ploy types` after changing bindings. It generates the project's environment types from `ploy.yaml`; do not hand-maintain generated declarations.

## Development and builds

- Use `ploy init <directory> --template <worker|nextjs|nextjs-auth>` to start a new project instead of writing `ploy.yaml` and `package.json` by hand.
- Use `ploy dev` for local development and the local dashboard.
- When an AI coding agent launches `ploy dev`, Ploy maintains project instructions that point back to this guide. Set `agentRules: false` in `ploy.yaml` to disable that behavior.
- Use `ploy build` for worker projects.
- Use `ploy vite` or `@meetploy/vite` for Vite-based applications.
- Keep framework and binding configuration in `ploy.yaml` rather than duplicating it in tool-specific files.

## Next.js page caching

Ploy generates `open-next.config.ts` on deployment and overwrites project copies. Use `ploy.yaml`, not OpenNext imports or provider-specific dependencies, to configure its adapter:

```yaml
kind: nextjs
nextjs:
  cache: static
```

`nextjs.cache` accepts `disabled` (the default), `static` or `isr`. `static` opts into read-only build-time prerenders and cache interception through the existing asset binding. It does not cache arbitrary authenticated HTTP responses. Middleware and dynamic routes still run normally, and Ploy's response instrumentation still applies. Keep user-specific pages dynamic.

Do not use `static` if the app needs ISR, `revalidatePath` / `revalidateTag`, mutable cached fetches, or runtime cache writes. Under `static`, timed page revalidation fails the build; runtime revalidation is unsupported. Cache contents change only with a new deployment. No writable cache or revalidation queue is provisioned. `ploy dev` uses the Next.js development server; verify production caching on a preview deployment. Remove the setting or use `disabled` to revert.

`isr` adds a platform-managed writable cache on top of the build-time prerenders: `export const revalidate = N`, `revalidateTag` / `revalidatePath` from `next/cache` in route handlers and server actions, and Pages Router `res.revalidate` (only supported under `isr`). Each deployment has its own entries; tags are per project. In cron, queue, workflow and timer handlers, use `revalidateTag(tag)` / `revalidatePath(path, type?)` from `@meetploy/nextjs`; they resolve to `false` instead of throwing (and log an error) when the revalidation could not be recorded or the deployment is not `isr`, and log a no-op in `ploy dev`. Responses carry `x-ploy-cache: hit|stale|miss|bypass` and, on hits and stale answers, `age`. Limits: 1 MiB per entry (larger pages render every time), 64 MiB per project, 10,000 tags. Cache failures render the page instead of failing the request; only a `revalidateTag`/`revalidatePath` in a route handler or server action that could not be recorded answers `503`, so it can be retried.

## Canonical packages

- `@meetploy/types` provides worker and binding types.
- `@meetploy/start` provides the type-safe worker framework.
- `@meetploy/nextjs` integrates Ploy bindings with Next.js.
- `@meetploy/vite` and `@meetploy/vite-plugin` provide Vite integration.
- `@meetploy/auth-react` provides React authentication components.
- `@meetploy/agent-sdk` provides high-level durable agent primitives.

Inspect the installed package exports and type declarations before using an API. Do not guess configuration keys, bindings, method names, pricing, limits, or plan availability.

## Canonical operator identity and private values

`ploy auth whoami --json` verifies the current login and prints only `{ issuer, subject }`. These are the canonical Ploy API issuer and user identity, not an email address, GitHub repository owner, session token or automatic application-tenant permission.

Use `ploy api project env set <projectId> <key> --stdin` to provision sensitive values without putting them in process arguments. Input is exact UTF-8, noninteractive, capped at 1 MiB, and cannot be combined with a positional value. Add `--json` to print the metadata of that write, including the `version` that identifies it. If the variable is renamed while the command runs, the command fails and writes nothing; an API older than this check still writes to the renamed variable, and the command then fails and says so. List/get output is redacted by default, including JSON; `--reveal` is an explicit sensitive-output operation. Avoid shell tracing and protect stdout when revealing credentials.

## Deployed databases

`ploy api db query <database> [sql] --org <id>` (alias `exec`) runs SQL against a deployed database. `<database>` is a database ID or a name unique in the organization; `ploy api db list --org <id>` shows both. The SQL comes from the argument, `--file <path>`, or stdin, and several semicolon-separated statements run in order, stopping at the first error. Output is a table per statement plus rows read/written, changes and duration; `--json` prints the raw results and meta. Anything other than `SELECT`, `VALUES`, `EXPLAIN`, a `WITH` query without a write, or an informational `PRAGMA` is treated as a write: it asks for confirmation in a terminal and needs `--yes` in scripts or when the SQL is piped in. A failed statement exits non-zero. This is production data: prefer reads, and change schema through migrations rather than ad-hoc DDL.

`ploy api db delete <database> --org <id>` and `ploy api cache delete <cache> --org <id>` permanently delete an organization's database or cache with all of its data (owners and admins only). Both accept an ID or a name unique in the organization (`ploy api cache list --org <id>` shows caches), ask for the name in a terminal, and need `--yes` in scripts. A database or cache that a live project still binds is refused; remove the binding from `ploy.yaml` and redeploy, or delete the project, first. A project's auth binding is removed the same way, and its users live in the bound database.

## Native desktop clients

`ploy api native-oauth client` manages persistent, organization-owned public clients. Creation returns an immutable namespaced client ID; configure the app with that exact ID instead of assuming a global name. Owner/admin confirmation is required for policy changes, revocation and deletion. Registry clients require explicit browser consent; public identity login is opt-in and never grants organization membership, platform access or repository permissions. Existing environment registrations remain compatible.

## Approved project runtimes

`ploy api project sandbox-policy` reads, sets or disables a project/org-owned digest-pinned Docker recipe. Every profile runs hardened: all capabilities dropped, no-new-privileges and a 512 pids limit. The default `isolated` profile adds no capabilities. `minimal-supervisor` adds only CHOWN, SETUID and SETGID, the measured minimum for a root task supervisor with a separate unprivileged agent UID; use it for such task sandboxes. The legacy `task-supervisor` profile also adds KILL and DAC_OVERRIDE. Policy selection is not hardening attestation.

`ploy api project sandbox-recipe` prepares, inspects, advances, activates and cleans up supported provider-native setup operations. Source/artifact hashes, approved software manifests and actual immutable snapshot identity are distinct from an OCI image digest. Managed native canary recipes explicitly use a small machine and the project's approved TTL (600 seconds by default); they cannot silently inherit a 24-hour or larger-machine default. `ploy api project sandbox launch` and `resume` accept `--machine-type small|default|large` for that one start. `exec`, `files-write`, `process-start` and `process-kill` accept `--require-running`, `resume` accepts `--resume-only`, `destroy` accepts `--confirm-erasure` and `sandbox-recipe activate` accepts `--expected-revision N`: the call then fails instead of starting, creating or replacing something. `ploy api project sandbox guards PROJECT_ID --org ORGANIZATION_ID` lists which of these the connected Ploy supports. `ploy api project sandbox-policy set-ttl PROJECT_ID --ttl-seconds N --confirm PROJECT_ID` lets an organization owner/admin set that approved TTL from 1 to 10800 seconds (3 hours); launches can only shorten it, and a launch that names no TTL gets at most 600 seconds. Activation does not enable application task admission or claim verified isolation. Global stock runtime defaults and unrelated projects are unchanged.

## Private protected-file profiles

`ploy api private-profile` provisions encrypted, project/owner/connection-bound files via `provision --stdin`, reads metadata without resuming a VM, reserves an absolute `lease`, initializes with `lease-launch`, and confirms fenced cleanup with `lease-stop` or connection-wide `revoke`. Raw profile bytes never belong in environment settings, command text, process arguments or templates. Boat protection is accurately labeled `root-owned-file`, not a Docker read-only mount; the actor runs as UID/GID 10001 with separate writable state.

Inspect `capabilities` first. Hosted execution remains unavailable until the fixed-dummy `proof` workflow records actual source/template-bound kernel and absolute-expiry observations; no operator `verified` flag enables it. Generic platform protection does not establish a vendor's subscription approval or native CLI compatibility. Lost initialization or cleanup responses require reconciliation of the same lease and authoritative connection revoke, never prompt replay or a fresh unbounded create key.

## Task AI credentials

`ploy api ai` uses the existing platform login and requires owner/admin membership of the exact `--org` and project. `configure <projectId> --org <id> --enabled true` enables an already eligible project's AI flag, never upgrades or funds it. `models <projectId> --org <id> --json` reads the actual upstream catalog without inference; do not guess model IDs, cost, or availability.

`delegate <projectId> --org <id> --tenant <id> --task <id> --models <exact-model...> --ttl-seconds 60 --max-requests 1 --json` issues a task-only credential, with a maximum lifetime of 600 seconds and expiry no later than the operator session. `--json` intentionally outputs that sensitive task token: protect stdout. `revoke <projectId> <grantId> --org <id> --yes` durably blocks future admissions, not accepted in-flight inference.

For unattended services, declare `ai: true` in `ploy.yaml` and use the platform-managed `env.AI.delegate(scope)` / `env.AI.revoke(grantId)` capability in the trusted worker. Do not bootstrap a service from a short-lived CLI task grant or put a platform CLI session, broad project credential, provider key, or signing secret in a task sandbox. Each renewal is a new bounded grant; authorize task ownership and revoke old grants explicitly. The gateway does not replay or retry prompts automatically.

## Ploy conventions

- Use TypeScript and top-level ESM imports.
- Access user-defined environment variables through `env.vars`; they are sourced from local `.env` files during development and project settings in deployed environments.
- Declare databases, queues, caches, state, workflows, file storage, timers, cron triggers, AI, authentication, and sandboxes as bindings in `ploy.yaml`.
- Application tables sharing the auth database may reference `ploy_users(id)`. `ploy dev` creates the auth tables in each `db` database before migrations and mirrors local sign-ups into `ploy_users` with the same IDs.
- For vector search, store embeddings in an `F32_BLOB(<dimensions>)` column, write them with `vector32(?)` (bind a `Float32Array` or the JSON text of an array), and rank with `ORDER BY vector_distance_cos(embedding, vector32(?)) LIMIT k`. Search is exact, so filter on an indexed partition column; `libsql_vector_idx()` and `vector_top_k()` are rejected.
- In server code, never pass `redirect: "error"` to `fetch()` or `new Request()`: deployed workers reject it with a `TypeError` even though TypeScript and Node accept it. Use `redirect: "manual"` and treat a 3xx `response.status` as the error. `cache` accepts only `"no-store"` or `"no-cache"` (omit it otherwise), and `mode`, `credentials` and `referrerPolicy` are ignored. See [Runtime Differences](https://docs.meetploy.com/workers/runtime-differences).
- Keep deployment code dependent on public `@meetploy/*` packages rather than underlying runtime-provider packages.
- Read the client IP address from `X-Real-IP`. The edge overwrites `X-Real-IP` and `X-Forwarded-For` with the address it saw (one entry, never a client-supplied chain). Ploy is not behind Cloudflare: `CF-Connecting-IP`, `True-Client-IP` and `X-Client-IP` pass through exactly as the client sent them, so never key rate limits, abuse checks or audit logs on them, and `request.cf` has no client address. A missing `X-Real-IP` (Next.js under `ploy dev`, service-binding calls) means "unknown".
- Consult [docs.meetploy.com](https://docs.meetploy.com) when this bundled overview does not cover a feature.
