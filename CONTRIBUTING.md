# Contributing to Ploy

Thanks for your interest in improving Ploy! This guide covers how to set up the monorepo, the conventions we follow, and how to get a change merged.

By participating, you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md). To report a security vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Ways to contribute

- **Report a bug** — open a [bug report](https://github.com/meetploy/ploy/issues/new?template=bug_report.yml) with steps to reproduce.
- **Suggest a feature** — open a [feature request](https://github.com/meetploy/ploy/issues/new?template=feature_request.yml) describing the problem you want solved.
- **Improve the docs** — documentation lives in `apps/docs/content`.
- **Send a pull request** — for anything larger than a small fix, open an issue first so we can agree on the approach.

## Development setup

You need Node.js, [pnpm](https://pnpm.io), and Docker.

```bash
pnpm install          # install all dependencies
docker compose up -d  # start PostgreSQL and Redis
pnpm setup            # reset the dev database, sync the schema, and seed data
pnpm dev              # start all development servers
```

Run every command from the repository root, not from individual app directories.

| Service    | URL                   |
| ---------- | --------------------- |
| UI         | http://localhost:3002 |
| API        | http://localhost:4002 |
| Docs       | http://localhost:3005 |
| PostgreSQL | localhost:5433        |
| Redis      | localhost:6380        |

To build a single app, use a Turbo filter so workspace dependencies are rebuilt first:

```bash
pnpm exec turbo run build --filter=ui
```

## Code style

- Ploy is a pure TypeScript project. Do not use `any` or `as any` unless absolutely necessary.
- Use tabs for indentation.
- Use top-level `import`s; no `require` or dynamic imports. Imports use `.js` extensions because the project is ESM.
- Examples and templates may only depend on `@meetploy/*` packages.
- Run `pnpm format` before committing to format code and fix lint issues. `pnpm lint` checks without fixing.
- If you change API routes, regenerate the OpenAPI client with `cd apps/ui && pnpm generate`.

## Tests

Start Docker services (`docker compose up -d`) before running tests.

```bash
pnpm test:unit                          # unit tests (*.spec.ts)
pnpm test:e2e                           # end-to-end tests (*.e2e.ts)
pnpm test:e2e examples/worker-simple    # a single e2e test
```

Add or update tests for the behavior you change, and run `pnpm build` to make sure production builds still pass.

## Database changes

The schema lives in `packages/db/src/schema.ts`. After changing it:

```bash
pnpm migrations --name <change_in_snake_case>  # e.g. project_description
pnpm setup                                     # refresh your local databases
```

Commit the generated migration as-is. Never write a migration by hand from scratch, and never edit a migration's `snapshot.json`.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `chore:`, …) and keep the title to 50 characters or fewer. Commit messages are checked by commitlint.
- Use the same format for pull request titles, and describe what changed and how you tested it.
- For changes to the dashboard UI, include screenshots (before and after, light and dark themes where relevant) taken from a locally seeded account.
- Never commit secrets. New configuration keys go in `.env.example` with placeholder values only.
- Do not include customer data, real project names, domains, or emails in code, screenshots, or tests.
- Local e2e runs can modify `examples/*/package.json` and `pnpm-lock.yaml`; restore those files before committing.

CI runs lint, migration checks, builds, unit tests, and e2e tests on every pull request.

## License

Ploy is licensed under the [GNU AGPLv3](LICENSE), except for the `ee/` directory, which is under the [Ploy Enterprise License](ee/LICENSE).
