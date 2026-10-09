---
name: migrations
description: Generate, review, edit, apply, or resolve conflicts for Drizzle database migrations in this repo. Use when changing packages/db/src/schema.ts, running pnpm migrations or pnpm migrate, touching packages/db/migrations, reviewing migration diffs, or handling migration merge conflicts.
---

# Migrations

Use this workflow for database schema changes and migration conflicts.

## Default: use generated SQL

Assume Drizzle applies migrations cleanly and tracks which have run.
Generate, review, and commit the migration without adapting its SQL by default.

Do not add guards for hypothetical reruns, partial application, or schema drift.
The exception is `CREATE INDEX IF NOT EXISTS` for an index pre-created
concurrently before deployment, as described below.
Regenerating an unmerged migration after syncing with `main` does not justify
compatibility with its earlier branch version. A speculative review warning is
not evidence that a migration ran outside the normal workflow.

## How Drizzle tracks migrations

- Each migration is a folder `packages/db/migrations/<YYYYMMDDHHMMSS>_<name>/` holding `migration.sql` and `snapshot.json`.
- The migrator records each applied folder name in `drizzle.__drizzle_migrations.name` and applies every local folder whose name is missing, regardless of timestamp. A branch migration older than migrations already on `main` still runs after merge.
- The folder name is the tracking key: never rename or delete a merged migration folder. A renamed folder runs again.
- Each `snapshot.json` lists its parents in `prevIds`. `drizzle-kit` follows that graph, and an open leaf merges into the next generated diff, so a snapshot with a wrong parent makes `pnpm migrations` emit destructive DROPs.

## Generate migrations

- Run all commands from the repository root.
- Make schema changes in `packages/db/src/schema.ts`. Tables use `snakeCase.table`, which maps camelCase fields to snake_case columns.
- Generate the migration with `pnpm migrations --name <name>`.
- Name it after the change in snake*case, at most four words: `<table>*<column>`for an added column,`<table>`for a new table,`<index*name>`for an index, and a`drop*`or`rename\_` prefix for destructive changes (`project_description`, `request_log_project_idx`, `drop_deployment_note`). Never keep Drizzle's random default name.
- If one migration mixes changes, name the destructive one; if that is unclear, split the schema change into separate migrations.
- `pnpm migrations` asks interactively whether a column was created or renamed when one table gains and loses columns in the same generation. The prompt needs a real TTY and hangs headless. Split it: generate the added columns first (keeping the old ones in the schema), then generate the removal.
- Review the new `packages/db/migrations/<timestamp>_<name>/` folder; confirm the SQL matches the name.

## Editing generated migrations

- Do not write a migration by hand from scratch. Generate it first with `pnpm migrations --name <name>`.
- The operational exception is avoiding locks on huge tables, especially when creating indexes. Treat all history tables as large when reviewing locking behavior.
- If that requires adaptation, edit only the generated `migration.sql`.
- Never manually edit any `snapshot.json`.
- If the TypeScript schema is wrong, fix `packages/db/src/schema.ts` and regenerate instead of patching snapshots.
- Use snake_case column names in SQL.

For a large-table index, keep the rollout simple: pre-create it with
`CREATE INDEX CONCURRENTLY` outside a transaction using its final generated
name, then use `CREATE INDEX IF NOT EXISTS` in the generated migration. Put the
pre-creation command in a SQL comment. This reuses the existing index on a live
database and still creates it on a fresh installation.

Do not introduce staged index names or procedural rollout logic for this
pattern. Keep the generated snapshot unchanged.

## Syncing with main

Migration folders from different branches do not conflict in git. After merging `main`, run:

```bash
pnpm migrations:check
```

It reports non-commutative migrations: branch migrations that touch the same objects as migrations merged to `main` since the branch point (for example, both add `lock.foo`). CI runs it as the `migrations` job, and it is the only guard before deploy. If it passes, keep the branch migration as-is; the next `pnpm migrations` joins the branches automatically. If it fails, regenerate the branch migration on top of `main`:

1. Commit everything under `packages/db/migrations/` and note any adaptation in your branch's `migration.sql`; regeneration emits vanilla SQL and drops it. Do not use `git stash` for this — lint-staged inserts its own backup stashes at position 0 in this repo.
2. Delete your branch's migration folder, then run `pnpm migrations --name <same name>`.
3. Re-apply only still-required adaptations. Do not carry speculative fallbacks forward.

Never resolve conflicts in migration SQL or snapshot JSON by hand. If git does report a conflict under `packages/db/migrations/`, reset the directory with `git restore --source=origin/main packages/db/migrations/` and regenerate your branch's migrations as above.

## Validation

- Inspect `git diff packages/db/src/schema.ts packages/db/migrations/`.
- Confirm snapshot changes came from `pnpm migrations`, not manual edits.
- Run `pnpm migrations:check`.
- Run `pnpm format` after changes.
- Run `pnpm build` after schema or migration changes.
