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
- `docker compose up -d` - Start PostgreSQL and Redis services

### Development

NOTE: these commands can only be run in the root directory of the repository, not in individual app directories.

- `pnpm dev` - Start all development servers (UI on :3002, API on :4002)
- `pnpm build` - Build all applications for production
- `pnpm clean` - Clean build artifacts and cache directories

### Code Quality

NOTE: these commands can only be run in the root directory of the repository, not in individual app directories.

Always run `pnpm format` before committing code. Run `pnpm generate` if API routes were modified.

- `pnpm format` - Format code and fix linting issues
- `pnpm lint` - Check linting and formatting (without fixing)
- `pnpm generate` - Regenerate OpenAPI schemas from API routes

### Testing

NOTE: these commands can only be run in the root directory of the repository, not in individual app directories.

- `pnpm test:unit` - Run unit tests (\*.spec.ts files)
- `pnpm test:e2e` - Run end-to-end tests (\*.e2e.ts files)

When running curl commands against the local API, you can use `test-token` as authentication.

### Database Operations

NOTE: these commands can only be run in the root directory of the repository, not in individual app directories.

- `pnpm run setup` – Reset db, sync schema, seed data (use this for development)

## Architecture Overview

**Ploy** is a monorepo containing an open-source documentation platform with GitHub integration:

### Core Services

- **API** (`apps/api`) - Backend API for user management, GitHub integration, repository sync (Hono + Zod + OpenAPI)
- **UI** (`apps/ui`) - Documentation platform frontend with dashboard and dynamic MDX rendering (Next.js App Router)

### Shared Packages

- **@ploy/db** - Database schema, migrations, and utilities (Drizzle ORM)
- **@ploy/auth** - Authentication utilities with GitHub OAuth via Better Auth

## Technology Stack

### Backend

- **Framework**: Hono (lightweight web framework)
- **Database**: PostgreSQL with Drizzle ORM
- **Caching**: Redis
- **Authentication**: Better Auth with GitHub OAuth integration
- **Validation**: Zod schemas
- **API Documentation**: OpenAPI/Swagger

### Frontend

- **Framework**: Next.js App Router (React Server Components)
- **State Management**: TanStack Query
- **UI Components**: Radix UI with Tailwind CSS
- **Build Tool**: Next.js (Turbopack during dev; Node/Edge runtime)
- **Navigation**: Use `next/link` for links and `next/navigation`'s router for programmatic navigation
- **Content**: Dynamic MDX rendering for documentation files

### Development Tools

- **Monorepo**: Turbo with pnpm workspaces
- **TypeScript**: Strict mode enabled
- **Testing**: Vitest for unit and E2E tests
- **Linting**: ESLint with custom configuration
- **Formatting**: Prettier

## Development Guidelines

### Database Operations

- Use Drizzle ORM with latest object syntax
- For reads: Use `db().query.<table>.findMany()` or `db().query.<table>.findFirst()`
- For schema changes: Use `pnpm run setup` instead of writing migrations which will generate .sql files
- Always sync schema with `pnpm run setup` after table/column changes

### Code Standards

- Always use top-level `import`, never use require or dynamic imports
- Use conventional commit message format and limit the commit message title to max 50 characters
- When writing pull request titles, use the conventional commit message format and limit to max 50 characters
- Always use pnpm for package management
- Use cookies for user-settings which are not saved in the database to ensure SSR works
- Apply DRY principles for code reuse
- No unnecessary code comments
- NEVER edit v1.d.ts files, they are automatically generated. rebuild with `pnpm build`.

### Testing and Quality Assurance

- Run `pnpm test:unit` and `pnpm test:e2e` after adding features
- Run `pnpm build` to ensure production builds work
- Run `pnpm format` after code changes
- Run `pnpm generate` after API route changes to update OpenAPI schemas

### Service URLs (Development)

- UI: http://localhost:3002
- API: http://localhost:4002
- PostgreSQL: localhost:5433
- Redis: localhost:6380

## Key Features

### Documentation Platform

- GitHub OAuth authentication for seamless integration
- Repository connection and synchronization
- Dynamic MDX file rendering with beautiful layouts
- Real-time documentation updates from GitHub repositories
- User dashboard for managing connected repositories

### GitHub Integration

- OAuth-based authentication with GitHub
- Repository listing and selection for documentation projects
- Automatic syncing of .mdx files from connected repositories
- Database tracking of repository content and metadata

### Database Schema

- Users with GitHub OAuth integration
- Connected repositories and their metadata
- Synchronized .mdx file content and structure
- User sessions and authentication tokens
