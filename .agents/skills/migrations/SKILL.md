---
name: migrations
description: Generate, review, edit, apply, or resolve conflicts for Drizzle database migrations in this repo. Use when changing packages/db/src/schema.ts, running pnpm migrations or pnpm migrate, touching packages/db/migrations, reviewing migration diffs, or handling migration merge conflicts.
---

# Migrations

Use this workflow for database schema changes and migration conflicts.

## Generate migrations

- Run all commands from the repository root.
- Make schema changes in `packages/db/src/schema.ts`.
- Generate Drizzle migration artifacts with `pnpm migrations`.
- Review the generated diff under `packages/db/migrations/`.
- Drizzle generates one folder per migration:
  - `packages/db/migrations/<YYYYMMDDHHmmss>_<name>/migration.sql`
  - `packages/db/migrations/<YYYYMMDDHHmmss>_<name>/snapshot.json`

## Editing generated migrations

- Do not write a migration by hand from scratch. Generate it first with `pnpm migrations`.
- If the generated migration needs adaptation, edit only the generated `.sql` file.
- Never manually edit any `snapshot.json` file.
- If the TypeScript schema is wrong, fix `packages/db/src/schema.ts` and regenerate instead of patching snapshot metadata.
- Use snake_case column names in SQL because Drizzle maps camelCase TypeScript fields to snake_case database columns.

Appropriate `.sql`-only edits include adding safe data backfills, adjusting a generated type cast, adding a `USING` clause, splitting statements for safer execution, or preserving data during a rename. Keep the generated snapshot exactly as Drizzle wrote it.

## Conflict resolution

Never resolve merge conflicts in migration SQL or snapshot JSON manually.

When merging with `main` and migration conflicts appear:

0. The reset in step 1 rewrites `packages/db/migrations/` from `origin/main`, and it acts on **tracked files only**. Two consequences:

- An untracked `.sql` (one you just generated but have not committed) survives the reset and then collides with what step 2 regenerates. It is also invisible to `git diff`, so the capture below would miss it.
- Any hand-adaptation of a generated `.sql` — a `USING` clause, a data backfill, a rename that preserves data — is reverted, and `pnpm migrations` emits vanilla SQL from the schema diff, so it will **not** come back on its own.

Commit (or delete) everything under the directory first, so nothing is untracked and the capture sees all of it:

```bash
git status --porcelain packages/db/migrations/   # must print nothing before continuing
git diff origin/main -- packages/db/migrations/ > /tmp/migration-adaptations.patch
```

Keep that patch as your reference and re-apply the adaptations by hand in step 3. Do not use `git stash` for this — lint-staged inserts its own backup stashes at position 0 in this repo, so a bare `git stash pop` can restore the wrong entry.

1. Reset migrations to `origin/main`:

```bash
git restore --source=origin/main packages/db/migrations/
```

2. Re-run generation from the repository root:

```bash
pnpm migrations
```

3. Review the regenerated SQL, then re-apply any adaptations you captured in step 0. Adapt only the generated `.sql` file.

## Parallel migrations from different PRs

The migrator applies every migration folder whose name is not yet recorded in `drizzle.__drizzle_migrations`, so a migration with an older timestamp that merges after a newer one still runs. Each `snapshot.json` records its parent(s) in `prevIds`, so two PRs branching from the same migration form two branches.

- `pnpm migrations:check` (CI job `migrations`) fails when those branches touch the same table/column (non-commutative), e.g. both add `lock.foo`. Branches touching unrelated entities pass, and the next `pnpm migrations` joins them automatically.
- Git no longer reports a conflict for this — each migration is its own folder — so the check is the only guard before deploy. On conflict, reset `packages/db/migrations/` to `origin/main` and regenerate as described above.

## Validation

- Inspect `git diff packages/db/src/schema.ts packages/db/migrations/`.
- Confirm any snapshot JSON changes came from `pnpm migrations`, not manual edits.
- Run `pnpm format` after changes.
- Run `pnpm migrations:check` to catch conflicts with migrations merged from other branches.
- Run `pnpm build` after schema or migration changes.
