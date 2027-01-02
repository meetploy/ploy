# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

### Agent commands

You can use the `commit` command to commit changes to the repository. Always commit using the conventional commit message format and trigger this after you are done with your work.

### Skills

Skills live in `.agents/skills/` and are symlinked into `.claude/skills/`. Add new ones in `.agents/skills/` and symlink them, so every agent runtime picks them up. Use them instead of improvising the workflow, and read the whole `SKILL.md` — never truncate it with `head`, `grep`, or a partial read:

| Skill                    | Use it for                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `local-test-environment` | Isolated UI/API, seeded password login, open signup, local Ploy Git and MinIO storage       |
| `migrations`             | Generating, editing, applying, or de-conflicting Drizzle migrations                         |
| `pull-request`           | Opening/updating PRs, syncing with main, screenshots, auto-merge through production rollout |
| `changelog`              | Writing a public changelog entry under `apps/ui/src/content/changelog`                      |
| `blog`                   | Writing a blog post under `apps/ui/src/content/blog`                                        |
| `knowledge-base`         | Writing a docs page with light/dark dashboard screenshots                                   |
| `core-web-vitals`        | Diagnosing and fixing LCP/CLS/INP regressions in the Next.js apps                           |

### Ignore directories

Ignore the `fs` directory. Do not read or modify files in this directory, as it is purely user-generated.

### Setup and Dependencies

For local dashboard testing and screenshots, load `.agents/skills/local-test-environment/SKILL.md` first. Run `pnpm local:setup` then `pnpm local:dev`; log in at `http://localhost:3002/login` with `admin@example.com` / `ploy-local-password`. Signup remains invite-gated: `pnpm local:invite` prints a fresh one-use signup link. `pnpm local:check` verifies login/signup without a browser. This workflow uses dedicated local services, Ploy Git source storage and MinIO deployment storage, without GitHub or customer data. Do not use the destructive `pnpm setup` command on a shared stack.

- `pnpm install` - Install all dependencies
- `pnpm setup` - Full development environment setup (starts Docker, syncs DB, seeds data)
- `docker compose up -d` - Start PostgreSQL and Redis services - run this before running dev or tests

### Development

NOTE: these commands can only be run in the root directory of the repository, not in individual app directories.

- `pnpm dev` - Start all development servers (UI on :3002, API on :4002, Docs on :3005)
- `pnpm build` - Build all applications for production. Always run this after finishing work on a feature.
- `pnpm build:core` - Build all apps except UI and Docs
- `pnpm --filter sandbox controller:bundle` - Regenerate the complete internal Root controller artifact after dependencies are built. Normal `pnpm build` also emits `apps/sandbox/dist/guest-controller/{controller.mjs,manifest.json}`; only the full manifest digest may pin a new recognized attempt. This does not select the new installer, register an image, configure an operator origin or enable execution. See `docs/execution-guest-controller.md`.
- `pnpm clean` - Clean build artifacts and cache directories

To build a single app, ALWAYS use a Turbo filter (e.g. `turbo run build --filter=<app>`). NEVER use `pnpm --filter <app> build` for builds: that runs the app's `tsc` directly without rebuilding workspace dependency packages first, so it compiles against stale `dist/` artifacts and produces spurious errors (e.g. "unknown enum value" or a cascade of `Cannot find module '@meetploy/...'`). Turbo's `build` depends on `^build`, so a Turbo filter builds the dependency packages in topological order first. If an isolated build fails with module-resolution or unknown-enum errors, it's the stale-dist symptom — run `pnpm build` from the root (or rebuild the specific dependency package with a Turbo filter); the `pnpm --filter <app> build` form alone will not fix it.

### Code Quality

NOTE: these commands can only be run in the root directory of the repository, not in individual app directories.

Always run `pnpm format` before committing code. Run `pnpm generate` (in apps/ui) if API routes were modified.

- `pnpm format` - Format code and fix linting issues. Always run this before committing code.
- `pnpm lint` - Check linting and formatting (without fixing)
- `cd apps/ui && pnpm generate` - Regenerate OpenAPI TypeScript types from API schemas

### Writing code

This is a pure TypeScript project. Never use `any` or `as any` unless absolutely necessary.
This repository uses tabs for indentation.

When you are done writing code features or bug fixes, always commit your changes. If in doubt, commit any changes.

### Testing

NOTE: these commands can only be run in the root directory of the repository, not in individual app directories.

Run `docker compose up -d` before running tests.

- `pnpm test:unit` - Run unit tests (\*.spec.ts files)
- `pnpm test:e2e` - Run end-to-end tests (\*.e2e.ts files)
- `pnpm test:e2e <pattern>` - Run a specific e2e test
  - Example: `pnpm test:e2e examples/worker-simple`

### Database Operations

NOTE: these commands can only be run in the root directory of the repository, not in individual app directories.

- `pnpm run setup` – Reset db, sync schema, seed data (use this for development)
- `pnpm sync` - Sync database schemas (dev and test)
- `pnpm push-dev` - Push schema to development database
- `pnpm seed` - Seed database with initial data

## Architecture Overview

**Ploy** is a monorepo containing an open-source, self-hostable serverless deployment platform. It provides:

- **Deployment Platform**: GitHub integration with automatic builds and branch deployments
- **Serverless Runtime**: Workers using Cloudflare workerd with SQLite databases, message queues, and durable workflows
- **AI Integration**: Built-in OpenAI-compatible gateway for AI-powered applications
- **Authentication**: Managed user auth with email/password, session management, and React components
- **Developer Tools**: CLI with local emulator for development

### Guidelines

#### DB

- Always prefer drizzle findMany/findFirst with the inline object syntax for reads.
  NEVER use imported helpers like `eq()`, `and()`, `or()` from `drizzle-orm` or `@meetploy/db`.

e.g.

```typescript
const installation = await db.query.githubInstallation.findFirst({
  where: {
    id: { eq: repository.githubInstallationId },
    deleted: false,
  },
});
```

#### General

Ploy depends on wrangler today, but we NEVER want to directly reference wrangler or CloudFlare dependencies. Examples and templates can only depend on ploy packages.

#### Worker service isolation

- Use native workerd service bindings as the security boundary between customer code and platform HTTP services. Register each platform service explicitly and bind it only to the trusted platform workers that need it.
- Customer workers must use the restricted global outbound worker for ordinary `fetch()` calls. Never route reserved platform hostnames such as `internal`, `db`, `broker`, `sandbox`, or `s3` through global outbound.
- Never expose raw platform service bindings on the customer worker's public environment. Generated wrappers may close over private bindings only to provide a resource-scoped facade whose project, deployment, or resource identifiers come from trusted wrapper configuration.
- Treat everything on a dynamic worker's `env` as reachable by customer code: the wrapper and customer modules share one isolate. Bind `db`, `broker`, `internal`, and `primary` into dynamic workers only through the handler's `PloyScopedService` loopback entrypoint (`apps/handler/src/scoped-service.ts`), whose props pin the deployment's own runtime paths, and keep `disallow_importable_env` in the dynamic worker's compatibility flags.
- Do not add shared handler-to-service authentication secrets when the service can be made unreachable through the workerd binding graph. Fix an overly broad binding or outbound route at the capability boundary instead.

### Protected native execution

- Never change global `BOAT_ORG` or the provider account's active wallet to enable one project. Explicit operator configuration retains precedence and invalid values deny. If it is absent, `execution-resource-owner-certification.ts` may resolve only the exact completed, policy-selected recipe operation, recompute all scope/provenance pins, verify actual owner/snapshot facts and reread the operation before certification. Caller descriptors, display names and old snapshot names are not authority. See `docs/resource-owner-certification.md`.

### Core tools

TypeScript code which gets compiled to .js files. Do not look or edit files in `dist` directories or .js files. The imports are always `.js` because the project uses ESM.

### Apps

- **API** (`apps/api`) - Backend API with GitHub integration, authentication, and webhooks (Hono + Zod + OpenAPI)
- **UI** (`apps/ui`) - Main dashboard and application frontend (Next.js App Router + TanStack Query)
- **Docs** (`apps/docs`) - Documentation site (Next.js + Fumadocs)
- **Builder** (`apps/builder`) - Background builder for GitHub repository syncing and processing
- **Handler** (`apps/handler`) - Edge handler using Cloudflare workerd runtime
- **Worker** (`apps/worker`) - Background job processor for async tasks
- **Internal** (`apps/internal`) - Internal API for handler-to-backend communication
- **Broker** (`apps/broker`) - Message broker for queue and workflow coordination
- **DB** (`apps/db`) - SQLite database service for D1 compatibility
- **DNS Resolver** (`apps/dns-resolver`) - Custom DNS resolver for deployment routing

### Public Packages (npm)

- **@meetploy/cli** - Command-line interface for local development (`ploy dev`, `ploy build`)
- **@meetploy/emulator** - Local development emulator for databases, queues, and workflows
- **@meetploy/start** - SDK for building workers with queues, workflows, and databases
- **@meetploy/nextjs** - Next.js integration package
- **@meetploy/types** - TypeScript type definitions for workers
- **@meetploy/auth-react** - React components for Ploy Auth (AuthProvider, SignInForm, SignUpForm)

### Internal Packages

- **@meetploy/db** - Database schema, migrations, and utilities (Drizzle ORM + PostgreSQL)
- **@meetploy/cache** - Redis caching layer (ioredis)
- **@meetploy/logger** - Structured logging (Pino)
- **@meetploy/instrumentation** - OpenTelemetry instrumentation for tracing
- **@meetploy/shared** - Lightweight shared utilities for all environments including workerd
- **@meetploy/tools** - Internal utilities with heavier dependencies (Node.js only)
- **@meetploy/storybook** - Shared UI components
- **@meetploy/mcp** - Model Context Protocol integration
- **@meetploy/dev-dashboard** - Local development dashboard UI

### Other Directories

- **examples/** - Example projects (ai-langchain, db-drizzle, worker-simple, workflow-simple, etc.)
- **infra/** - Infrastructure and deployment configurations (Docker, Kubernetes)
- **ee/** - Enterprise edition features
- **templates/** - Project templates for `ploy init`

### Package Guidelines: shared vs tools

- **@meetploy/shared**: Thin utilities that work everywhere, including Cloudflare workerd. Keep dependencies minimal. Use for types, simple validation, URL utilities.
- **@meetploy/tools**: Utilities with complex dependencies that only run in Node.js. Use for file operations, YAML parsing (ploy-config), build tools. Never import from `apps/handler` or other workerd code.

## Technology Stack

### Backend

- **Framework**: Hono (lightweight web framework with OpenAPI support)
- **Database**: PostgreSQL with Drizzle ORM
- **Caching**: Redis (ioredis)
- **Authentication**: Better Auth with GitHub OAuth, Passkey, and Email/Password support
- **Validation**: Zod schemas with drizzle-zod integration
- **API Documentation**: OpenAPI/Swagger via @hono/zod-openapi
- **GitHub Integration**: @octokit/rest for GitHub API, webhooks support
- **Payments**: Stripe integration
- **Email**: Ploy Email (`@meetploy/email`); account emails are sent from `PLATFORM_EMAIL_FROM` on a verified Ploy Email domain
- **Build System**: Docker-based build environment for Next.js applications
- **Analytics**: PostHog

### Frontend

- **Framework**: Next.js 15 App Router (React 19 + Server Components)
- **State Management**: TanStack Query for server state
- **UI Components**: Radix UI with Tailwind CSS 4
- **Build Tool**: Next.js with Turbopack in dev mode
- **Navigation**: Use `next/link` for links and `next/navigation`'s router for programmatic navigation
- **Forms**: React Hook Form with Zod validation
- **Payments**: Stripe React SDK
- **Charts**: Recharts
- **Animations**: Framer Motion
- **Content**: Fumadocs for documentation site with MDX support

### Development Tools

- **Monorepo**: Turbo with pnpm workspaces
- **TypeScript**: Strict mode enabled. `tsc` is TypeScript 7 (`@typescript/native`); the root `typescript` package is the TypeScript 6 compatibility build, kept because ESLint, tsup and openapi-typescript need the JavaScript compiler API that 7 does not ship. Packages using such tools must alias `typescript` the same way
- **Testing**: Vitest for unit and E2E tests
- **Linting**: ESLint with custom configuration
- **Formatting**: Prettier
- **Git Hooks**: Husky with lint-staged and commitlint

## Development Guidelines

### Database Operations

- Use the local `migrations` skill for migration generation, review, edits, and merge conflicts.
- `runMigrations()` requires an explicit nonblank `DATABASE_URL` before constructing a database client; it never falls back to a development target. For isolated tests, verify the resolved host, port and database belong to the owned fixture before importing/running the migrator. A container readiness check alone does not bind the Node process to that database.
- Use Drizzle ORM with latest object syntax
- The schema uses camelCase in TypeScript but the actual database columns are snake_case (tables are declared with `snakeCase.table()` from `drizzle-orm/pg-core`). When writing raw SQL, always use snake_case column names (e.g. `user_id`, not `userId`).
- For reads: Use `db().query.<table>.findMany()` or `db().query.<table>.findFirst()`
- Schema is defined in `packages/db/src/schema.ts`
- For schema changes: edit `packages/db/src/schema.ts`, then generate migration artifacts with `pnpm migrations --name <name>`, naming the migration after the change in snake_case (`project_description`, `drop_deployment_note`) — never keep Drizzle's random default name. `pnpm run setup` pushes the schema to the local databases and reseeds them — it does **not** generate migrations, so run both.
- Always refresh local database state with `pnpm run setup` after table/column changes
- Commit the generated SQL as-is by default. Do not add guards for hypothetical reruns. For a large-table index pre-created concurrently under its final name, use `CREATE INDEX IF NOT EXISTS` in the generated migration; see the `migrations` skill.
- The operational exception is avoiding locks on huge tables, especially when creating indexes. Treat all history tables as large when reviewing locking behavior.
- If that requires adaptation, edit only the generated `migration.sql`.
- Never manually edit a migration's `snapshot.json` — if the SQL is wrong because the schema is wrong, fix `schema.ts` and regenerate.
- **Migration conflicts**: **NEVER resolve merge conflicts in migration files manually. NEVER manually edit snapshots.** Each migration is its own folder, so git rarely reports a conflict; after merging main, run `pnpm migrations:check`. If it fails, delete your branch's migration folder and regenerate with `pnpm migrations --name <same name>`. Never rename or delete a merged migration folder — the folder name is the migrator's tracking key. See the `migrations` skill for the full procedure.
- Do not write a migration by hand from scratch. Generate it first with `pnpm migrations --name <name>`.

### Code Standards

- Always use top-level `import`, never use require or dynamic imports
- Use conventional commit message format and limit the commit message title to max 50 characters
- Use the local `pull-request` skill for opening pull requests, writing/updating PR titles and descriptions, syncing a branch with main, and embedding screenshots in a PR body
- Write pull request links in full (`https://github.com/meetploy/ploy/pull/<n>`) in every PR status, summary and handoff, never as a bare `#<n>`; a commit hash does not replace the PR link.
- When writing pull request titles, use the conventional commit message format and limit to max 50 characters
- When creating a pull request, always write/update both the PR title and description; if the PR's scope changes in later commits, update the title and description to reflect the final scope before handing it off
- Always open pull requests as normal ready-for-review PRs, not draft PRs, unless the user explicitly asks for a draft
- Screenshots in a PR description are for changes to the dashboard UI (`apps/ui`) and the admin UI (`ee/`). For a change to an existing screen, show a before/after pair; for anything with light and dark styling, include both themes. NEVER screenshot `apps/docs`, and do not screenshot content-only changes elsewhere (marketing copy, changelog entries, MDX prose) — prose always renders fine, so the screenshot proves nothing
- When checking out an existing PR or remote branch, always set its upstream (`gh pr checkout <n>`, or `git checkout -B <branch> FETCH_HEAD && git branch --set-upstream-to=origin/<branch>`) so plain `git pull` and `git push` work afterwards
- **Create git worktrees under `/tmp`, never inside the repository.** Use `git worktree add /tmp/ploy-<topic> -b <branch> origin/main` — not `.worktrees/` or any other directory in the checkout. A worktree inside the repo gets crawled by editors, file watchers, search indexes, linters, and Turbo/pnpm, multiplies the size of the project directory with its own `node_modules` and build output, and is easy to forget. A worktree needs its own `pnpm install` before you build or test in it
- **Always start from the latest `main`.** Before any new task, run `git checkout main && git pull --rebase` and branch off from there. Never start new work on a leftover feature branch, and switch back to `main` when a branch's work is done (pushed or merged). Only stay on a feature branch when the task explicitly continues it
- When syncing a feature branch with main, default to a merge commit; only rebase when it is required or clearly the better choice, and say why
- When pulling remote changes into a branch that has local commits (especially `main` before a direct push), use `git pull --rebase`, never a plain `git pull`. `main` must not contain merge commits
- Do not --amend commits after pushing to remote
- **Never force push on main/master**: Force pushing is only allowed on feature branches, never on the default branch
- **Lock file conflicts**: When resolving conflicts involving `pnpm-lock.yaml`, just run `pnpm install` to automatically resolve them
- Local e2e runs dirty `examples/*/package.json`, `examples/*/wrangler.json`, and `pnpm-lock.yaml` via the build-worker step. Never commit those diffs — `git restore` them before committing or pushing
- Always use pnpm for package management
- In the UI, do not use `useEffect` for data fetching; instead, use TanStack Query for all data fetching and state management
- Do not use broad try/catch in API handlers unless to check for specific errors; instead, let errors propagate and be handled by the global error handler
- Do not add explicit caching or memoization around `process.env` reads or parsed env-var values unless there is a measured hot-path need
- Use cookies for user-settings which are not saved in the database to ensure SSR works
- Apply DRY principles for code reuse
- No unnecessary code comments
- NEVER edit v1.d.ts files in apps/ui, they are automatically generated via `cd apps/ui && pnpm generate`

### Destructive and Privileged Actions

Any action that deletes or irreversibly changes user data or infrastructure (deleting or resetting a database, deleting a project/organization/domain, moving resources between organizations, managing members, rotating credentials) MUST be restricted to organization owners and admins. Do this by default, without being asked.

- **Authorize on the server**: check the caller's role in the API handler with `canManageOrganization()` from `@meetploy/shared` and throw `new HTTPException(403, ...)` otherwise. Never rely on the UI to enforce access.
- **Gate the UI too**: hide or disable the control with the same `canManageOrganization()` helper so members never see an action that will 403, and state why it is unavailable.
- **Require explicit confirmation**: destructive UI actions need a confirmation dialog; for irreversible ones the user must type `DELETE` before the confirm button enables, backed by a matching required confirmation field on the API route.
- Never widen an existing permission check when adding a new endpoint next to it — reuse the strictest one that applies.

### Privacy and Sensitive Data

Ploy hosts other people's code, environment variables, databases, and traffic. Treat everything that flows through it as confidential by default.

- **Never read or modify the `fs` directory.** It holds user-generated deployment content, not repo source. Do not read it for debugging, do not quote it, do not commit it.
- **Never commit secrets.** `.env`, `.envrc`, and `.claude/settings.local.json` are gitignored and hold real credentials. New configuration keys go into `.env.example` with placeholder values only — never a real token, key, or connection string.
- **Never paste secrets into anything durable.** Commit messages, PR titles/bodies, changelog and blog entries, docs, and issue comments are public. Redact tokens, API keys, GitHub installation tokens, and connection strings from any command output you quote, and truncate rather than reproduce a `.env` dump.
- **Deployment, build, and worker logs are customer data.** The `build_log` table and runtime logs can contain a customer's source, environment values, and request payloads. Don't copy them into PRs, docs, or public content; when debugging, reproduce locally instead.
- **Use only local seeded data in screenshots and examples.** Every screenshot in a PR or docs page must come from a locally seeded or self-created account. No real customer names, project names, domains, emails, or IDs.
- **Don't query or mutate production to answer a question** without explicit approval — reproduce against the local stack (`pnpm run setup`) first, and say so if production access is genuinely the only option.
- **Don't send repo or customer content to external services** beyond what the task requires. Uploading a file, screenshot, or log excerpt to a third-party API publishes it; it may be retained or indexed even if later deleted.
- Public content (docs, changelog, blog, comparisons) must not name a customer or reproduce their code without explicit permission.

### Creating New Packages

When adding a new package to the monorepo, copy these configuration files from an existing package (e.g., `packages/shared`):

- `.prettierignore` - Prettier ignore patterns
- `.lintstagedrc.json` - Lint-staged configuration
- `eslint.config.mjs` - ESLint configuration

This ensures consistent linting and formatting across all packages.

### Component Reuse and Extraction

**NEVER introduce duplicate components.** Before creating any new component, utility, hook, or type:

1. **Search first**: Always search the codebase for existing implementations before writing new code
2. **Reuse existing**: If a similar component exists, extend or adapt it rather than creating a duplicate
3. **Extract to shared packages**: When a component, utility, or type is:
   - Used by multiple apps (e.g., both `apps/api` and `apps/ui`)
   - Likely to be needed by other packages in the future
   - A common pattern that would be reintroduced elsewhere
4. **Import from shared packages**: Always import shared components from their canonical location, never copy-paste code between apps
5. **Refactor on discovery**: If you find duplicate code during development, refactor it into a shared package before continuing
6. **Think ahead**: If implementing something that another package will likely need, extract it immediately rather than waiting for duplication to occur

### Testing and Quality Assurance

- Run `pnpm test:unit` and `pnpm test:e2e` after adding features
- Run `pnpm build` to ensure production builds work
- Run `pnpm format` after code changes
- Run `cd apps/ui && pnpm generate` after API route changes to update OpenAPI TypeScript types. CI runs `pnpm build && git diff --exit-code`, so a stale generated client fails the build with a dirty-tree error rather than a useful message
- Both `ci.yml` (lint, migration conflict check, generated-output check, build + stack smoke test, unit tests) and `e2e.yml` (4 shards) run automatically on every pull request — there is no on-demand comment trigger; e2e only skips for forks and dependabot

### Clean Up After Yourself

When a task is done, remove everything you created to do it. Leave the machine and any shared environment as you found them.

- Stop dev servers, builders, watchers, and other background processes you started.
- Remove Docker containers, volumes, and networks you created (e.g. a throwaway Postgres or Redis on another port). Never touch the shared `docker compose` stack or containers you didn't start.
- Delete temporary directories and files, such as scratch repos, recordings, and helper scripts in `/tmp` or `.context/`.
- Remove git worktrees you created (`git worktree remove /tmp/ploy-<topic>`), along with their local branches once merged. Delete remote branches you pushed for the task, including `assets/*` screenshot branches, once their PR has merged.
- Remove test resources you created in production or staging (test projects, repositories, organizations), unless the user asked to keep them.
- In your final summary, list anything you deliberately left in place and why.

### Public Content

Changelog entries, blog posts, and docs pages are public and permanent. Use the `changelog`, `blog`, and `knowledge-base` skills rather than improvising the format.

- Never invent prices, limits, plan gating, or capabilities — read the shipping commit and the docs page, and confirm the behavior in code.
- Never mention wrangler, workerd, or any Cloudflare dependency in public content. The public surface is `ploy.yaml` and the `@meetploy/*` packages.
- Content collections are schema-validated in `apps/ui/content-collections.ts`; `turbo run build --filter=ui` is what catches a bad frontmatter block, and `turbo run build --filter=docs` catches a broken docs page.

### Service URLs (Development)

- UI: http://localhost:3002
- API: http://localhost:4002
- Docs: http://localhost:3005
- PostgreSQL: localhost:5433
- Redis: localhost:6380

## Key Features

### Deployment Platform

- Organizations and projects management
- GitHub repository integration with automated deployments
- Branch-based deployments with commit tracking
- Deployment status tracking (pending, syncing, building, uploading, success, failure)
- Deployment logs and error tracking
- Both static and dynamic project types
- Custom deployment URLs

### GitHub Integration

- GitHub OAuth authentication
- GitHub App installations for repository access
- Webhook handling for push events and repository updates
- Repository syncing with metadata tracking
- Background workers for processing repository content

### User Management

- Multi-provider authentication (GitHub OAuth, Passkey, Email/Password)
- Organization-based multi-tenancy
- User roles and permissions
- Session management with Better Auth

### Database Schema

Core tables:

- `user` - User accounts with authentication
- `session` - Active user sessions
- `account` - OAuth provider accounts
- `organization` - Multi-tenant organizations
- `user_organization` - User membership in organizations
- `project` - Projects with deployment configurations
- `repository` - Connected GitHub repositories
- `deployment` - Deployment records with status tracking
- `build_log` - Build logs for deployments
- `github_installation` - GitHub App installations
- `github_webhook` - Incoming GitHub webhook events
- `passkey` - WebAuthn passkey credentials

## No documentation files

Do not write documentation `.md` files: no design notes, plans, runbooks, architecture write-ups, feature READMEs or `docs/*.md`. They go out of date and nobody maintains them. Put what a reader must know in the code as a short comment, in a test, or in the pull request description. This file, skills and the product's published docs site are not meant.
