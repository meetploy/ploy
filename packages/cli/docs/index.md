# Ploy agent guide

This guide describes the Ploy version installed with this CLI. Prefer it and the installed `@meetploy/*` package types over patterns remembered from other serverless platforms or older Ploy releases.

## Project configuration

Every Ploy project is configured by `ploy.yaml`. Keep runtime bindings, compatibility settings, build commands, output paths, and project kind there. Do not introduce provider-specific configuration or dependencies when a Ploy package or `ploy.yaml` field provides the capability.

Common project kinds are `worker`, `dynamic`, `static`, and `nextjs`. A repository containing multiple `ploy.yaml` files is treated as a workspace; `ploy-workspace.yaml` may configure workspace-wide discovery and development settings.

Run `ploy types` after changing bindings. It generates the project's environment types from `ploy.yaml`; do not hand-maintain generated declarations.

## Development and builds

- Use `ploy dev` for local development and the local dashboard.
- When an AI coding agent launches `ploy dev`, Ploy maintains project instructions that point back to this guide. Set `agentRules: false` in `ploy.yaml` to disable that behavior.
- Use `ploy build` for worker projects.
- Use `ploy vite` or `@meetploy/vite` for Vite-based applications.
- Keep framework and binding configuration in `ploy.yaml` rather than duplicating it in tool-specific files.

## Canonical packages

- `@meetploy/types` provides worker and binding types.
- `@meetploy/start` provides the type-safe worker framework.
- `@meetploy/nextjs` integrates Ploy bindings with Next.js.
- `@meetploy/vite` and `@meetploy/vite-plugin` provide Vite integration.
- `@meetploy/auth-react` provides React authentication components.
- `@meetploy/agent-sdk` provides high-level durable agent primitives.

Inspect the installed package exports and type declarations before using an API. Do not guess configuration keys, bindings, method names, pricing, limits, or plan availability.

## Ploy conventions

- Use TypeScript and top-level ESM imports.
- Access user-defined environment variables through `env.vars`; they are sourced from local `.env` files during development and project settings in deployed environments.
- Declare databases, queues, caches, state, workflows, file storage, timers, cron triggers, AI, authentication, and sandboxes as bindings in `ploy.yaml`.
- Keep deployment code dependent on public `@meetploy/*` packages rather than underlying runtime-provider packages.
- Consult [docs.meetploy.com](https://docs.meetploy.com) when this bundled overview does not cover a feature.
