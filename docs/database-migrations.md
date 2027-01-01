# Database migrations at startup

With `RUN_MIGRATIONS=true` the API applies pending migrations before it listens.
`runMigrations()` in `packages/db/src/migrate.ts` limits how long they wait for
locks on a live database.

## Limits

While a migration waits for a table lock, every later query on that table waits
behind it, reads included. The server therefore cancels lock waits of the
migration connection:

| Wait                                                                 | Limit      |
| -------------------------------------------------------------------- | ---------- |
| For another instance to finish migrating, before anything is applied | 10 seconds |
| For each lock a migration needs                                      | 2 seconds  |
| The same, in a run that applies `20260810211925`                     | 10 seconds |

`20260810211925_empty_dreaming_celestial` was merged before these limits and
raises its own for the rest of the run. This concerns new installations and
upgrades from before it, not a database that already has it.

The limits are set after connecting and replace any `lock_timeout` from
`DATABASE_URL`, the role or the database. Other connections keep their own
settings. There is no option to change them.

These are limits per lock, not for the whole start. Waits that end just in time
add up, and a statement that has its lock can run as long as it needs, such as
checking a new constraint against a large table. The limits rely on one server
session, so `DATABASE_URL` must not point to a pooler that shares sessions
between transactions.

## Failures

Migrations are never run a second time by the same process. An error does not
prove that repeating them is safe: the same code is used for a cancelled wait, a
refused `NOWAIT` and a failed commit. The API logs an error and exits.

That is usually the error of the failed migration. If the rollback or closing the
connection fails as well, their error can take its place, so the log may name a
lost connection and not the first cause. Judge the result by the ledger, not by
the error.

Every new start is a new attempt and applies whatever the ledger does not list.
Kubernetes restarts a failed container by itself. Pausing a rollout does not stop
that, it only keeps further pods from being replaced. Before a rollout with
pending migrations, know how to stop the new pods themselves.

Pending migrations and their ledger rows share one transaction, so a failed run
normally leaves nothing behind. After the first failure:

1. Stop further attempts. Make sure that no container with the new version is
   left to restart, and that no `ploy-migrations` session is left in
   `pg_stat_activity`.
2. Check that `drizzle.__drizzle_migrations` has exactly the migrations from
   before or exactly those and all new ones. Anything else needs a repair by
   hand, not another attempt.
3. Find what held the lock in `pg_stat_activity` and `pg_locks`, usually a long
   or idle transaction. Let it finish.
4. Only then let an operator start one API instance again.

## Writing migrations

A migration must not contain `COMMIT`, `ROLLBACK` or similar, and must not change
`lock_timeout` in any way. The one exception is the exact statement in
`20260810211925`. `migrate.integration.spec.ts` checks this in CI:

- It applies all migrations to an empty database and looks at the commands the
  server completed and at the limit in effect after each statement. Comments and
  limits set only for the transaction do not hide anything from it.
- No other migration may contain the text `lock_timeout`, not even in a comment.

This catches mistakes and is not a full SQL analysis. It misses a limit that is
changed and restored within one statement under a name put together at run time,
and code that does not run on an empty database. Review covers those.
