# Ploy

Ploy is an open-source serverless platform for building and deploying workers,
Next.js apps, and full-stack applications. It provides a complete runtime with
Cloudflare-compatible D1 and KV bindings, queues, workflows, authentication,
caching, and more, all deployable to your own infrastructure or via the hosted
version at [meetploy.com](https://meetploy.com).

**[Documentation](https://docs.meetploy.com)** · [meetploy.com](https://meetploy.com) · [GitHub](https://github.com/meetploy/ploy)

## Features

### Workers

Deploy serverless functions using Cloudflare's workerd runtime with fast cold starts. Write standard `fetch`-handler workers or use `@meetploy/start` for a type-safe framework with Zod validation, Drizzle ORM, and auto-generated OpenAPI docs.

```typescript
// Minimal worker
export default {
  fetch() {
    return new Response("hi!");
  },
};
```

### Ploy Start — Type-Safe Worker Framework

`@meetploy/start` is a batteries-included framework for building workers with full TypeScript inference, Zod validation, and built-in support for databases, queues, and workflows.

```typescript
import { ploy, z } from "@meetploy/start";

const worker = ploy<PloyEnv>()
  .get("/", { response: z.object({ message: z.string() }) }, async () => {
    return { message: "Hello from Ploy!" };
  })
  .build();

export default worker;
```

### SQLite Databases (D1)

D1-compatible SQLite databases that persist across deployments. Use Drizzle ORM for type-safe queries.

### Durable KV State

KV-compatible durable state bindings backed by SQLite, with metadata, bulk
reads, listing, binary values, and Ploy's atomic JSON `update()` API.

### Message Queues

Durable message queues for background job processing with automatic retries.

### Workflows

Multi-step durable workflows with state persistence and automatic recovery from failures.

### Authentication

Managed user authentication with email/password, sessions, and React components via `@meetploy/auth-react`.

### Caching

Redis-compatible caching layer for fast key-value storage.

### File Storage

Object storage for files and assets, compatible with the S3 API.

### Timers

Durable timers for delayed execution and scheduling.

### Scheduled Jobs (Cron)

Run workers on a schedule using cron expressions.

### AI Integration

Built-in OpenAI-compatible AI gateway for building AI-powered applications.

### Next.js Integration

Deep integration with Next.js App Router via `@meetploy/nextjs`. Use all Ploy features (databases, queues, auth) directly from Next.js server components and actions.

### CLI

`@meetploy/cli` provides `ploy init` for scaffolding a project from a template, `ploy dev` for local development with hot reloading, `ploy types` for generating TypeScript types from `ploy.yaml`, and `ploy build` for building workers.

### Local Emulator

Full-featured local emulator for databases, queues, workflows, and all other Ploy services. Everything works locally without any cloud connection.

### GitHub Integration

Connect repositories and deploy automatically on every push. Branch deployments, preview URLs, real-time build logs.

## Getting Started

Scaffold a new worker with the CLI and run it locally:

```bash
npx @meetploy/cli init my-app
cd my-app
pnpm install
pnpm dev
```

Pass `-t nextjs` or `-t nextjs-auth` to start from a Next.js template instead.

See the [docs](https://docs.meetploy.com) for full guides on building workers, Next.js integration, databases, queues, workflows, and more.

## Packages

| Package                | Description                                   |
| ---------------------- | --------------------------------------------- |
| `@meetploy/cli`        | CLI: `ploy dev`, `ploy types`, `ploy build`   |
| `@meetploy/start`      | Type-safe worker framework with Zod + Drizzle |
| `@meetploy/nextjs`     | Next.js App Router integration                |
| `@meetploy/types`      | TypeScript type definitions for workers       |
| `@meetploy/auth-react` | React components for Ploy Auth                |
| `@meetploy/emulator`   | Local development emulator                    |

## Development Setup

1. Install dependencies:

   ```bash
   pnpm install
   ```

2. Start development servers:

   ```bash
   pnpm dev
   ```

3. Build for production:

   ```bash
   pnpm build
   ```

4. Run tests:
   ```bash
   pnpm test:unit
   pnpm test:e2e
   ```

## Folder Structure

- `apps/api` - Backend API (GitHub integration, auth, webhooks)
- `apps/ui` - Dashboard frontend (Next.js)
- `apps/docs` - Documentation site (Fumadocs)
- `apps/handler` - Edge handler using workerd runtime
- `apps/builder` - Repository syncing and build runner
- `apps/worker` - Background job processor
- `apps/broker` - Message broker for queues and workflows
- `apps/db` - SQLite database service (D1 compatibility)
- `packages/` - Shared packages (see table above)
- `examples/` - Example projects
- `templates/` - Project templates for `ploy init`
- `ee/` - Enterprise edition features

## Self-Hosting

Deploy Ploy on your own infrastructure using Docker Compose:

```bash
curl -fsSL https://raw.githubusercontent.com/meetploy/ploy/main/scripts/install.sh | sudo bash -s -- prod
```

See the [Self-Hosting Guide](https://docs.meetploy.com/self-host) for full instructions.

## License

- **Open Source**: AGPLv3 — see [LICENSE](LICENSE)
- **Enterprise**: Commercial license for features in `ee/` — see [ee/LICENSE](ee/LICENSE) and contact contact@meetploy.com
