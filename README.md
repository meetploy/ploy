<div align="center">

<img src="apps/ui/public/logo.png" alt="Ploy" width="96" height="96" />

# Ploy

**The open serverless cloud.**

Deploy anything. Own everything. Git push to ship apps and agents on one serverless cloud — with databases, queues, cron, durable workflows, sandboxes, auth, and model access built in. Run it on our cloud or on your own infrastructure.

[![License: AGPLv3 + Enterprise](https://img.shields.io/badge/license-AGPLv3%20%2B%20Enterprise-blue)](LICENSE)
[![npm @meetploy/cli](https://img.shields.io/npm/v/@meetploy/cli?label=%40meetploy%2Fcli)](https://www.npmjs.com/package/@meetploy/cli)
[![GitHub stars](https://img.shields.io/github/stars/meetploy/ploy?style=flat)](https://github.com/meetploy/ploy/stargazers)
[![Docs](https://img.shields.io/badge/docs-docs.meetploy.com-black)](https://docs.meetploy.com)

[Website](https://meetploy.com) · [Documentation](https://docs.meetploy.com) · [Self-host](https://docs.meetploy.com/self-host-quickstart) · [Discord](https://meetploy.com/discord)

<img src="apps/ui/public/opengraph.png" alt="Ploy — the open serverless cloud" width="800" />

</div>

## Get started

- **Use the hosted cloud** — [sign up at meetploy.com](https://meetploy.com/signup), connect a GitHub repository, and push.
- **Self-host it** — run the whole platform on your own server with the [self-hosting quickstart](https://docs.meetploy.com/self-host-quickstart).
- **Star the repo** — [⭐ meetploy/ploy](https://github.com/meetploy/ploy) helps more people find Ploy.
- **Join the community** — ask questions and share what you're building on [Discord](https://meetploy.com/discord).

## Quickstart

Install the CLI:

```bash
npm install -g @meetploy/cli
```

Write a worker in `src/index.ts`:

```typescript
export default {
  async fetch(request, env) {
    const { results } = await env.DB.prepare("SELECT * FROM users").all();
    return Response.json(results);
  },
};
```

Declare the bindings it needs in `ploy.yaml` (the `build` script in `package.json` runs `ploy build`):

```yaml
kind: dynamic
build: pnpm build
out: dist
db:
  DB: default
```

Run it locally with every binding emulated, then generate types for `env`:

```bash
ploy dev    # worker on http://localhost:3000, dev dashboard on http://localhost:4000
ploy types  # writes env.d.ts from ploy.yaml
```

To deploy, connect the repository at [meetploy.com](https://meetploy.com) (or your self-hosted instance) and push. Production deploys from your main branch; every other branch gets its own preview URL. You can also push straight to a [Ploy Git](https://docs.meetploy.com/platform/ploy-git) repository with `ploy push`, no GitHub account needed.

See the [CLI docs](https://docs.meetploy.com/cli) and the framework guides for [Next.js](https://docs.meetploy.com/nextjs), [Vite](https://docs.meetploy.com/vite), and [TanStack Start](https://docs.meetploy.com/tanstack-start).

## Features

Everything an app or agent needs to run in production, attached with a line of `ploy.yaml`:

| Feature                                                                                                 | What you get                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Push to deploy**                                                                                      | GitHub or Ploy Git sources, preview URLs for every branch, one-step rollbacks, [skew protection](https://docs.meetploy.com/platform/skew-protection), and [monorepos](https://docs.meetploy.com/platform/monorepos). |
| **[Workers](https://docs.meetploy.com/workers)**                                                        | TypeScript on an isolate-based serverless runtime that starts in milliseconds and scales to zero when idle.                                                                                                          |
| **[Databases](https://docs.meetploy.com/databases)**                                                    | SQLite databases per project with migrations from git, a SQL editor, and a table browser. Works with Drizzle ORM.                                                                                                    |
| **[Queues](https://docs.meetploy.com/queues)**                                                          | Durable message queues with automatic retries, consumed by the same worker.                                                                                                                                          |
| **[Workflows](https://docs.meetploy.com/workflows)**                                                    | Multi-step durable workflows with per-step retries and step tracking.                                                                                                                                                |
| **[Cron](https://docs.meetploy.com/workers/cron) & [timers](https://docs.meetploy.com/workers/timers)** | Scheduled handlers on cron expressions, plus durable one-shot and recurring timers.                                                                                                                                  |
| **[State](https://docs.meetploy.com/workers/state) & [cache](https://docs.meetploy.com/workers/cache)** | Durable key-value state with atomic JSON updates, and a Redis-backed cache with TTLs.                                                                                                                                |
| **[File storage](https://docs.meetploy.com/workers/file-storage)**                                      | Store and serve files through an S3-compatible API.                                                                                                                                                                  |
| **[AI](https://docs.meetploy.com/ai)**                                                                  | Add `ai: true` and call models through `env.AI` or any OpenAI-compatible SDK, with credentials managed per deployment.                                                                                               |
| **[Auth](https://docs.meetploy.com/auth)**                                                              | Email and password sign-up, sessions, and React components via `@meetploy/auth-react`, stored in your own database.                                                                                                  |
| **[Sandboxes](https://docs.meetploy.com/sandboxes)**                                                    | Run shell commands, clone repositories, and execute generated code in isolated, long-lived sandboxes from a worker.                                                                                                  |
| **Static sites & frameworks**                                                                           | Static sites, Vite, Next.js via `@meetploy/nextjs`, and TanStack Start.                                                                                                                                              |
| **[Local development](https://docs.meetploy.com/cli/dev)**                                              | `ploy dev` emulates databases, queues, workflows, and every other binding locally, with a dev dashboard.                                                                                                             |

Building a template? Add a [Deploy to Ploy button](https://docs.meetploy.com/platform/deploy-to-ploy) to its README so others can clone and deploy it in one flow.

## Packages

| Package                                                                      | Description                                              |
| ---------------------------------------------------------------------------- | -------------------------------------------------------- |
| [`@meetploy/cli`](https://www.npmjs.com/package/@meetploy/cli)               | `ploy dev`, `ploy types`, `ploy build`, `ploy push`, API |
| [`@meetploy/start`](https://www.npmjs.com/package/@meetploy/start)           | Type-safe worker framework with Zod and Drizzle          |
| [`@meetploy/nextjs`](https://www.npmjs.com/package/@meetploy/nextjs)         | Next.js App Router integration                           |
| [`@meetploy/types`](https://www.npmjs.com/package/@meetploy/types)           | TypeScript types for worker bindings                     |
| [`@meetploy/auth-react`](https://www.npmjs.com/package/@meetploy/auth-react) | React components for Ploy Auth                           |
| [`@meetploy/emulator`](https://www.npmjs.com/package/@meetploy/emulator)     | Local emulator for all Ploy services                     |

## Self-hosting

Ploy runs the same on your hardware as on the hosted cloud. On a Linux server:

```bash
curl -fsSL https://raw.githubusercontent.com/meetploy/ploy/main/scripts/install.sh | sudo bash -s -- prod
```

The script installs Docker if needed, writes a sample `/opt/ploy/.env`, and starts every service; the dashboard is then on port `3002`. Use `simple` instead of `prod` for a single all-in-one container. See the [self-hosting quickstart](https://docs.meetploy.com/self-host-quickstart) and the full [self-hosting guide](https://docs.meetploy.com/self-host).

## Repository layout

| Path                      | Contents                                          |
| ------------------------- | ------------------------------------------------- |
| `apps/api`                | Backend API: GitHub integration, auth, webhooks   |
| `apps/ui`                 | Dashboard and marketing site (Next.js)            |
| `apps/docs`               | Documentation site                                |
| `apps/handler`            | Request handler that runs deployed workers        |
| `apps/builder`            | Repository syncing and build runner               |
| `apps/worker`             | Background job processor                          |
| `apps/broker`, `apps/db`  | Queue/workflow broker and SQLite database service |
| `packages/`               | Public npm packages and shared internal libraries |
| `examples/`, `templates/` | Example projects and starter templates            |
| `ee/`                     | Enterprise edition features (commercial license)  |

## Contributing

Contributions are welcome. Local development needs Node.js, pnpm, and Docker:

```bash
pnpm install
pnpm setup   # starts Postgres and Redis, syncs the schema, seeds data
pnpm dev     # UI on :3002, API on :4002, docs on :3005
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow and our [Code of Conduct](CODE_OF_CONDUCT.md). Please report security issues privately as described in [SECURITY.md](SECURITY.md), not in public issues.

## License

Ploy is open source under the [GNU AGPLv3](LICENSE), except for the contents of the `ee/` directory, which are under the commercial [Ploy Enterprise License](ee/LICENSE). For enterprise licensing, contact [contact@meetploy.com](mailto:contact@meetploy.com).
