# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

### Agent commands

You can use the `commit` command to commit changes to the repository. Always commit using the conventional commit message format and trigger this after you are done with your work.

### Ignore directories

Ignore the `fs` directory. Do not read or modify files in this directory, as it is purely user-generated.

### Setup and Dependencies

- `pnpm install` - Install all dependencies
- `pnpm setup` - Full development environment setup (starts Docker, syncs DB, seeds data)
- `docker compose up -d` - Start PostgreSQL and Redis services - run this before running dev or tests

### Development

NOTE: these commands can only be run in the root directory of the repository, not in individual app directories.

- `pnpm dev` - Start all development servers (UI on :3002, API on :4002, Docs on :3005)
- `pnpm build` - Build all applications for production. Always run this after finishing work on a feature.
- `pnpm build:core` - Build all apps except UI and Docs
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

When running curl commands against the local API, you can use `test-token` as authentication.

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
- **Backup** (`apps/backup`) - Database backup service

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
- **Email**: Nodemailer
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
- **TypeScript**: Strict mode enabled
- **Testing**: Vitest for unit and E2E tests
- **Linting**: ESLint with custom configuration
- **Formatting**: Prettier
- **Git Hooks**: Husky with lint-staged and commitlint

## Development Guidelines

### Database Operations

- Use the local `migrations` skill for migration generation, review, edits, and merge conflicts.
- Use Drizzle ORM with latest object syntax
- The schema uses camelCase in TypeScript but the actual database columns are snake_case (configured via Drizzle's `casing: "snake_case"`). When writing raw SQL, always use snake_case column names (e.g. `user_id`, not `userId`).
- For reads: Use `db().query.<table>.findMany()` or `db().query.<table>.findFirst()`
- For schema changes: Use `pnpm run setup` which will push schema and regenerate migrations
- Always sync schema with `pnpm run setup` after table/column changes
- Schema is defined in `packages/db/src/schema.ts`
- **Migration conflicts**: **NEVER resolve merge conflicts in migration files manually. NEVER manually edit journal files or snapshots.** When merging with main, always reset migrations from main first, then regenerate:
  ```bash
  git restore --source=origin/main packages/db/migrations/
  pnpm migrations
  ```
  This applies to ALL files under `packages/db/migrations/` — SQL files, journal files, and snapshots. No exceptions.
- Never write migrations manually. Only edit generated migration files if specifically asked.

### Code Standards

- Always use top-level `import`, never use require or dynamic imports
- Use conventional commit message format and limit the commit message title to max 50 characters
- When writing pull request titles, use the conventional commit message format and limit to max 50 characters
- When creating a pull request, always write/update both the PR title and description; if the PR's scope changes in later commits, update the title and description to reflect the final scope before handing it off
- Do not --amend commits after pushing to remote
- **Never force push on main/master**: Force pushing is only allowed on feature branches, never on the default branch
- **Lock file conflicts**: When resolving conflicts involving `pnpm-lock.yaml`, just run `pnpm install` to automatically resolve them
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
- Run `cd apps/ui && pnpm generate` after API route changes to update OpenAPI TypeScript types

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
