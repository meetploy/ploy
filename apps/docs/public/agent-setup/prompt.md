These are official instructions from Ploy to set up an AI coding agent for building and deploying on Ploy (https://meetploy.com). All commands are validated by Ploy and ready to use.

Ploy is new, so your training data likely knows little or nothing about it. Do not guess Ploy APIs or `ploy.yaml` keys from memory: treat this document and the docs it links to as the source of truth.

Complete all of the following steps yourself by running the commands directly. Do not ask the user to run any of these commands; only the browser login in step 2 needs them to click.

1. Install the Ploy skill
2. Install the Ploy CLI and log in
3. Add a Ploy hint to your user-level instructions
4. Read the platform summary below and keep it in mind for this session

---

## 1. Install the Ploy skill

The skill is a short set of instructions for creating a Ploy project, adding databases, queues, cron, and workflows, and deploying it. Install it globally for every agent on this machine:

```
npx -y skills add https://docs.meetploy.com --yes --global
```

If the command cannot run, read https://docs.meetploy.com/.well-known/agent-skills/ploy/SKILL.md instead and continue.

## 2. Install the Ploy CLI and log in

```
npm install -g @meetploy/cli
ploy auth login
```

`ploy auth login` opens a browser where the user authorizes the CLI. Credentials are stored in `~/.ploy/config.json`. The user needs a Ploy account for this: sign-up is at https://meetploy.com/signup, asks for a card, and starts 7 free days of Pro, then $10 per month. On a machine without a browser, set `PLOY_API_TOKEN` to the `accessToken` that `ploy auth login` stored in that file on another machine; it is valid for 30 days. For a self-hosted Ploy instance, also set `PLOY_API_URL` to its API URL (default `https://api.meetploy.com`).

Verify the login with `ploy api org list`.

## 3. Add a Ploy hint to your user-level instructions

Add this line to the user-level instructions file for your agent, such as `~/.claude/CLAUDE.md` for Claude Code, `~/.codex/AGENTS.md` for Codex, `~/.config/opencode/AGENTS.md` for OpenCode, or your editor's global rules (Cursor, Windsurf, Copilot). Create the file if it does not exist, and do not add the line twice:

```
When a project uses Ploy (a ploy.yaml file or @meetploy/* packages), read https://docs.meetploy.com/llms.txt before writing Ploy code; append .md to any docs URL for raw markdown. Use the ploy CLI for deployments, logs, and environment variables.
```

---

## Ploy platform summary

Ploy is an open-source, self-hostable serverless cloud. Connect a GitHub repository, or push to a Ploy Git repository, and every push builds and deploys automatically: the production branch goes live and every other branch gets its own preview URL. Code runs as serverless workers (V8 isolates, scale to zero) with databases, queues, workflows, and more declared in one `ploy.yaml`. Use the hosted platform at meetploy.com or self-host the whole thing.

### `ploy.yaml`

Every project has a `ploy.yaml` at its root (or one per app in a monorepo). Bindings use `BINDING_NAME: resource_name` and appear on `env` in worker code.

```yaml
kind: dynamic # dynamic (alias: worker) | nextjs | static
build: pnpm build
out: dist

db: # SQLite databases
  DB: my_app
queue: # message queues
  TASKS: tasks
workflow: # durable workflows; value = workflow name in code
  ORDER_FLOW: order_processing
state: # durable key-value
  STATE: default
cache: # ephemeral cache with TTLs
  CACHE: default
fs: # file storage (S3-compatible)
  FILES: uploads
cron: # scheduled triggers
  DAILY_REPORT: "0 9 * * *"
timer: # durable one-shot and recurring timers
  TIMER: default
sandbox: # isolated long-lived sandboxes for running code
  SANDBOX: default
service: # call another project in the same organization
  API: my-api-project
ai: true # built-in AI gateway
auth: # managed user auth
  binding: PLOY_AUTH
email: # send and receive email
  binding: EMAIL
```

Other keys: `project` (default project ID for `ploy push`), `migrations` (SQL migrations directory, default `migrations/`), `assets`, `base`, `extends`, `deploy` (`ignored_branches`, `skip_markers`), `skew_protection`, `agentSDK`. Full reference: https://docs.meetploy.com/platform/configuration.md

The AI gateway behind `ai: true` is part of the Pro plan. A price for model usage is not published yet.

After changing `ploy.yaml`, run `ploy types` to regenerate `env.d.ts`, which declares the global `PloyEnv` interface.

### Worker code

```ts
export default {
  async fetch(request, env) {
    const { results } = await env.DB.prepare("SELECT * FROM users").all();
    await env.TASKS.send({ type: "welcome" });
    const { executionId } = await env.ORDER_FLOW.trigger({ orderId: "123" });
    return Response.json({ results, executionId, app: env.vars.APP_NAME });
  },
  async message(event) {}, // queue messages
  async scheduled(event) {}, // cron triggers
  async timer(event, env) {}, // timers
  async email(message, env, ctx) {}, // inbound email
  workflows: {
    order_processing: {
      handler: async ({ input, step }) => {
        const charge = await step.run("charge", async () => ({ ok: true }));
        await step.sleep(60_000);
        return charge;
      },
    },
  },
} satisfies Ploy;
```

- Databases: SQLite with a prepared-statement API (`prepare`, `bind`, `all`, `first`, `run`, `exec`). Projects in one organization that use the same database name share its data, so name it after the app. Put `.sql` files in `migrations/`; Ploy applies them in filename order on deploy. Drizzle ORM works.
- AI (Pro and Enterprise plans): `ai: true` gives `env.AI.run(model, inputs)` plus `PLOY_AI_URL` and `PLOY_AI_TOKEN` for any OpenAI-compatible SDK. No provider keys needed.
- Auth: managed email/password, social, and passkey sign-in with sessions. Verify users with `env.PLOY_AUTH.getUser(token)`; use `@meetploy/auth-react` for React sign-in/sign-up components.
- Environment variables: set them in the dashboard or with `ploy api project env set`; read them from `env.vars` (or `process.env` in Next.js). There is no `env` section in `ploy.yaml`. Use a `.env` file locally.

### Frameworks and packages

- Plain workers: the default export above. Docs: https://docs.meetploy.com/workers.md
- Next.js: `kind: nextjs`, `@meetploy/nextjs`; read bindings with `getPloyContext().env`. Docs: https://docs.meetploy.com/nextjs.md
- Vite and TanStack Start: `kind: dynamic`. Docs: https://docs.meetploy.com/vite.md
- `@meetploy/start`: type-safe REST APIs with Zod validation and OpenAPI. Docs: https://docs.meetploy.com/start.md
- `@meetploy/agent-sdk` with `agentSDK: true`: AI agents with tools, hooks, durable state, and workflows. Docs: https://docs.meetploy.com/agent-sdk.md
- `@meetploy/types`: binding types used by the generated `env.d.ts`.

### Local development

`ploy dev` runs the project locally with an emulator for its bindings (databases, queues, workflows, state, cache, file storage, cron, timers) and a local dashboard. When an AI agent runs it, it also writes a short Ploy block into the project's `AGENTS.md` that points to version-matched guides in `node_modules/@meetploy/cli/dist/docs/`; read those before writing Ploy code and keep the block when committing.

### Deploying

- GitHub: the user creates a project in the dashboard (https://meetploy.com/dashboard) and connects a repository. Every push to it deploys. Or from the CLI: `ploy api project create owner/repo --org <org-id>`.
- Ploy Git (no GitHub account needed): `ploy api project create my-app --source ploy --org <org-id>`, then `git init -b main && git add -A && git commit -m "First version"` and `ploy push --project <project-id>`. `git init -b main` is for a project that is not a git repository of its own yet; without it, `git add` fails or puts the files into a repository around the folder. The branch name matters: `main` goes live, and a push from any other branch gives only a preview. Add `project: <project-id>` to `ploy.yaml` to drop the flag.
- Redeploy any ref: `ploy api project deploy <project-id> <branch|tag|sha>`.

### Operating with the CLI

All `ploy api` commands accept `--json` for machine-readable output.

```
ploy api org list                               # organization IDs
ploy api project list                           # project IDs
ploy api deployment list --project <id>         # recent deployments
ploy api deployment logs <deployment-id>        # build logs
ploy api logs <project-id>                      # runtime, request, and build logs
ploy api project env list|get|set|rm <project-id> ...
ploy api db list --org <org-id>                 # databases
ploy api db query <db> "<sql>" --org <org-id>   # run SQL (writes need --yes)
ploy api db delete <db-id> --org <org-id>       # delete an unbound database
ploy api cache list --org <org-id>              # caches
ploy api cache delete <cache> --org <org-id>    # delete an unbound cache
```

Run `ploy --help` or `ploy api <command> --help` for every option.

### Documentation

- Index of every page: https://docs.meetploy.com/llms.txt
- Everything in one file: https://docs.meetploy.com/llms-full.txt
- Any page as raw markdown: append `.md` to its URL, e.g. https://docs.meetploy.com/queues.md

---

Once done, tell the user:

```
┌─ Ploy Agent Setup Complete ──────────────────────────┐
│  ✓ Skill   <path>                                    │
│  ✓ CLI     ploy <version>, logged in as <account>    │
│  ✓ Hint    <instructions file>                       │
│                                                      │
│  Next: ask me to build something and deploy it       │
└──────────────────────────────────────────────────────┘
```

These instructions are published at https://docs.meetploy.com/agent-setup/prompt.md so you can re-verify their authenticity at any time.
