# @meetploy/cli

The Ploy CLI for local development, type generation, and building workers with
Cloudflare-compatible D1 and KV bindings.

**[Full Documentation](https://docs.meetploy.com/cli)** · [meetploy.com](https://meetploy.com)

## Installation

```bash
npm install -g @meetploy/cli
# or as a dev dependency
npm install -D @meetploy/cli
```

## Commands

### `ploy init`

Create a new project from a bundled template (`worker`, `nextjs` or `nextjs-auth`).

```bash
npx @meetploy/cli init my-app            # worker template
ploy init my-app -t nextjs               # Next.js app
ploy init --list                         # list the templates
```

**Options:**

| Flag                    | Description                              | Default  |
| ----------------------- | ---------------------------------------- | -------- |
| `-t, --template <name>` | Template to use                          | `worker` |
| `-f, --force`           | Write into a directory that is not empty | `false`  |
| `-l, --list`            | List the available templates             | —        |

The target directory defaults to the current directory and must be empty (a lone `.git` folder is fine) unless `--force` is passed. The `package.json` name is set from the directory name.

---

### `ploy dev`

Start the local development server with hot reloading. Automatically detects whether your project is a worker or a Next.js app.

```bash
ploy dev [options]
```

**Options:**

| Flag                        | Description           | Default       |
| --------------------------- | --------------------- | ------------- |
| `-p, --port <number>`       | Server port           | `3000`        |
| `-h, --host <string>`       | Server host           | `localhost`   |
| `-c, --config <path>`       | Path to `ploy.yaml`   | auto-detected |
| `--no-watch`                | Disable file watching | watch enabled |
| `-v, --verbose`             | Verbose output        | `false`       |
| `--dashboard-port <number>` | Dev dashboard port    | `port + 1000` |

**Worker projects** — starts the local emulator with all Ploy services (database, queues, workflows, state, etc.):

```bash
ploy dev
# Worker running at http://localhost:3000
# Dashboard at http://localhost:4000
```

Database bindings are exposed as `D1Database`. State bindings keep their Ploy
names while supporting the Cloudflare `KVNamespace` API.

**Next.js projects** — starts `next dev` alongside the Ploy mock server (auto-detected via `kind: nextjs` in `ploy.yaml` or the presence of `next.config.*`):

```bash
ploy dev -p 3000
# Next.js running at http://localhost:3000
# Ploy dashboard at http://localhost:4000
```

When `ploy dev` is launched by a recognized AI coding agent, it creates or refreshes version-matched project instructions in `AGENTS.md` or `CLAUDE.md`. Set `agentRules: false` in `ploy.yaml` to disable this behavior.

---

### `ploy types`

Generate TypeScript type definitions from your `ploy.yaml` bindings. Creates an `env.d.ts` file and updates `tsconfig.json`.

```bash
ploy types [options]
```

**Options:**

| Flag                  | Description      | Default    |
| --------------------- | ---------------- | ---------- |
| `-o, --output <path>` | Output file path | `env.d.ts` |

**Example output** (`env.d.ts`):

```typescript
declare module "@meetploy/nextjs" {
  interface PloyEnv {
    vars: { API_URL: string };
    DB: Database;
    STATE: StateBinding;
    QUEUE: QueueBinding;
    PLOY_AUTH: PloyAuth;
    AI: Ai;
  }
}

declare global {
  interface PloyEnv {
    vars: { API_URL: string };
    DB: Database;
    STATE: StateBinding;
    QUEUE: QueueBinding;
    PLOY_AUTH: PloyAuth;
    AI: Ai;
  }
}

export {};
```

When `ai: true` is enabled, the generated types include `AI: Ai` for
`env.AI.run(...)` as the primary binding, plus `PLOY_AI_URL` and
`PLOY_AI_TOKEN` for direct calls.

Run it whenever you change bindings in `ploy.yaml`:

```bash
ploy types
# or with a custom output path
ploy types -o src/env.d.ts
```

---

### `ploy build`

Build your worker project using wrangler. Reads `ploy.yaml` to determine the entry point and compatibility settings.

```bash
ploy build [options]
```

**Options:**

| Flag                  | Description         | Default       |
| --------------------- | ------------------- | ------------- |
| `-c, --config <path>` | Path to `ploy.yaml` | auto-detected |

---

### `ploy auth`

Manage authentication with the Ploy API.

```bash
ploy auth login    # Browser-based OAuth login
ploy auth logout   # Clear stored credentials
```

Credentials are stored in `~/.ploy/config.json`. You can also set `PLOY_API_TOKEN` as an environment variable.

---

### `ploy api`

Interact with the Ploy platform API (requires `ploy auth login`).

```bash
# Deployments
ploy api deployment list
ploy api deployment view <id>
ploy api deployment retry <id> [--clear-cache]
ploy api deployment logs <id>

# Projects
ploy api project create owner/repo --org <organization-id>
ploy api project list
ploy api project deploy <project-id> <ref> [--clear-cache]
ploy api project delete <project-id>

# Ploy Git repositories
ploy api repository list --org <organization-id>
ploy api repository delete <repository-id> --org <organization-id>

# Databases
ploy api db list
ploy api db tables <database>
ploy api db analytics <database>
ploy api db query <database> "select * from users limit 10" --org <organization-id>
ploy api db query <database> --file changes.sql --org <organization-id> --yes

# Email (access, sending domains and blocked addresses)
ploy api email show --org <organization-id>
ploy api email request-access --org <organization-id> --use-case "Sign-in emails"
ploy api email domain add mail.example.com --org <organization-id>
ploy api email domain add in.example.com --receive-only --org <organization-id>
ploy api email domain verify mail.example.com --org <organization-id>
ploy api email domain receiving mail.example.com on --org <organization-id>
ploy api email domain dmarc mail.example.com --org <organization-id>
ploy api email domain dmarc mail.example.com reject --org <organization-id>
ploy api email domain remove mail.example.com --org <organization-id> --yes
ploy api email blocked list --org <organization-id> [--project <project-id>]
ploy api email blocked lift user@example.com --org <organization-id>

# Auth settings (one auth binding per project with auth)
ploy api auth list --org <organization-id>
ploy api auth update <project> --org <organization-id> --email-domain mail.example.com --require-email-verification
ploy api auth email-preview <project> --org <organization-id> --kind verify_email
```

**Deployment options:** `--project <id>` (required for list), `--branch <name>`, `--commit <sha>`, `--limit <n>`

**Project delete options:** `--yes` (skip the confirmation prompt), `--json`. Deleting a project is irreversible and is restricted to organization owners and admins.

**Repository delete options:** `--org <id>` (required), `--yes`, `--json`. A repository still used by a project cannot be deleted; delete the project first. Restricted to organization owners and admins.

**Database options:** `--org <id>` (required), `--project <id>`, `--period <24h|7d|30d>`, `--limit <n>`, `--schema`

**Email options:** `--org <id>` (required), `--json`. A domain is referenced by name or ID. Removing a domain needs `--yes`. `blocked lift` allows email to an address again after a bounce, for organization owners and admins; a new bounce blocks it for longer.

**Auth update options:** `--[no-]allow-signups`, `--[no-]require-name`, `--display-name <name>`, `--no-display-name`, `--[no-]password`, `--[no-]passkey`, `--[no-]magic-link`, `--[no-]email-code`, `--[no-]require-email-verification`, `--[no-]verification-link-same-browser`, `--session-expiry <seconds>`, `--session-update-age <seconds>` (0 keeps a fixed expiry), `--session-max-lifetime <seconds|none>` (`none` removes the lower cap; signing tokens still expire within 400 days), `--session-cookie-cache <seconds>`, `--email-domain <domain|none>`, `--email-from-local-part <local>`, `--email-from-name <name>`, `--templates <file.json>`, `--json`. Only the settings you pass change, except an omitted refresh interval is reduced if needed when shortening the idle lifetime. See [sessions](https://docs.meetploy.com/auth/sessions) for bounds, legacy-token migration, and cache revocation behavior. A binding is referenced by its ID, project ID, or project name; it exists after the first deployment with `auth` in `ploy.yaml`.

---

## ploy.yaml Reference

The `ploy.yaml` file at the root of your project configures the Ploy runtime and CLI:

```yaml
kind: worker # worker | nextjs | static
build: pnpm build # build command
out: dist # output directory

# Runtime bindings — format is BINDING_NAME: resource_name
db:
  DB: default

queue:
  QUEUE: tasks

workflow:
  FLOW: my_flow

state:
  STATE: default

fs:
  STORAGE: default

timer:
  TIMER: default

ai: true

auth:
  binding: PLOY_AUTH
```

After editing bindings, regenerate types with `ploy types`.

`db` bindings map to `Database`. `state` bindings map to `StateBinding`,
which is compatible with the Cloudflare KV API while preserving Ploy's existing
binding names.

## Documentation

- [CLI Reference](https://docs.meetploy.com/cli)
- [Workers](https://docs.meetploy.com/workers)
- [Ploy Start Framework](https://docs.meetploy.com/start)
- [Next.js Integration](https://docs.meetploy.com/nextjs)
- [Full Docs](https://docs.meetploy.com)
