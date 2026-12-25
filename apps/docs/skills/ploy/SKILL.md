---
name: ploy
description: Build and deploy TypeScript web apps, APIs, and background jobs on Ploy. Use when a project has a ploy.yaml or an @meetploy package, or when the user asks to put a Next.js, React, or TypeScript app online with a database, queue, cron, workflow, file storage, or sign-in.
---

# Ploy

Ploy runs TypeScript and JavaScript apps. One `ploy.yaml` declares the app and the resources it uses, and every push builds and deploys it. Ploy does not run Docker containers, Python, Go, or long-lived processes.

Do not guess `ploy.yaml` keys or APIs. Read the docs page for what you are adding. Append `.md` to any docs URL for markdown; the index is https://docs.meetploy.com/llms.txt.

## Start a project

```bash
npx @meetploy/cli init my-app -t nextjs   # or: -t worker, -t nextjs-auth
cd my-app
npm install
npm run dev
```

Next.js listens on port 3000 and a plain worker on 8787. `ploy dev` emulates databases, queues, cron, and workflows, and shows them on a dashboard whose address it prints.

For an existing Next.js app, add a `ploy.yaml` with `kind: nextjs` and set `output: "standalone"` in the Next.js config. For a static site or single-page app:

```yaml
kind: static
build: npm run build
out: dist
```

## Add a database

```yaml
# ploy.yaml
kind: dynamic
build: npm run build
out: dist
db:
  DB: my_app
```

Projects in one organization that use the same database name share its data, so name the database after the app. Create tables in `migrations/001_create_notes.sql`; `ploy dev` applies migrations on start, and a production deploy applies them before it goes live. Never edit a migration that has been applied; add a new file.

```ts
// src/index.ts
import type { Database } from "@meetploy/types";

interface Env {
  DB: Database;
}

export default {
  async fetch(request: Request, env: Env) {
    const { results } = await env.DB.prepare(
      "SELECT id, text FROM notes WHERE id > ?",
    )
      .bind(0)
      .all();
    return Response.json({ notes: results });
  },
};
```

In Next.js, install `@meetploy/nextjs` and read the same binding with `getPloyContext().env.DB` in server code. Local bindings need this in `next.config.mjs` (not `.ts`, where the top-level `await` fails):

```js
import { initPloyForDev } from "@meetploy/nextjs";

if (process.env.NODE_ENV === "development") {
  await initPloyForDev();
}

export default { output: "standalone" };
```

## Add background work

| Need                              | `ploy.yaml`                      | Handler                 |
| --------------------------------- | -------------------------------- | ----------------------- |
| Work after the response           | `queue: { TASKS: my_tasks }`     | `message(event, env)`   |
| Work on a schedule (UTC)          | `cron: { NIGHTLY: "0 2 * * *" }` | `scheduled(event, env)` |
| Several steps that survive errors | `workflow: { FLOW: my_flow }`    | `workflows.my_flow`     |

Send with `env.TASKS.send(payload)`; the handler reads `event.payload`. Queues deliver at least once, so make handlers safe to repeat. In a worker the handlers sit next to `fetch` in the default export. In Next.js they go in `app/ploy.ts`.

Docs: https://docs.meetploy.com/queues.md, https://docs.meetploy.com/workers/cron.md, https://docs.meetploy.com/workflows.md

## Deploy

The user needs a Ploy account. Sign-up is at https://meetploy.com/signup, asks for a card, and starts 7 free days of Pro, then $10 per month. Self-hosted Ploy needs no account with Ploy.

```bash
npx @meetploy/cli auth login                                        # opens a browser once
npx @meetploy/cli api org list --json                               # organization id
npx @meetploy/cli api project create my-app --source ploy --org <org-id> --json
git init -b main && git add -A && git commit -m "First version"
npx @meetploy/cli push --project <project-id>
npx @meetploy/cli api deployment list --project <project-id> --json
npx @meetploy/cli api deployment logs <deployment-id>
```

`git init -b main` is for a project that is not a git repository of its own yet; without it, `git add` fails or puts the files into a repository around the folder. The branch name matters: `main` goes live, and a push from any other branch gives only a preview.

Commit the lockfile: the build installs with it, and npm, pnpm, and Yarn are supported. On a machine without a browser, set `PLOY_API_TOKEN` to the `accessToken` that `ploy auth login` stored in `~/.ploy/config.json` on another machine. It is valid for 30 days. Treat it as a password.

To deploy from GitHub instead, the user connects the repository in the dashboard, and every push deploys.

## Check your work

- `npm run build` passes and the lockfile is committed.
- The deployment status is `success`; if not, read its logs, fix the cause, and push again.
- Set secrets with `npx @meetploy/cli api project env set <project-id> KEY --stdin`, never in the repository. Locally they come from `.env`.
