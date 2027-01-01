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
refused `NOWAIT` and a failed commit. The API exits with the original error, and
the next start applies whatever the ledger does not list.

Pending migrations and their ledger rows share one transaction, so a failed run
normally leaves nothing behind. After a failure on a lock:

1. Check that `drizzle.__drizzle_migrations` has either none or all of the new
   migrations.
2. Find what holds the lock in `pg_stat_activity` and `pg_locks`, usually a long
   or idle transaction. Let it finish.
3. Start one API instance again. An orchestrator that restarts the API does this
   by itself, so stop the rollout if it keeps failing.

## Writing migrations

A migration must not contain `COMMIT`, `ROLLBACK` or similar, and must not change
settings such as `lock_timeout`. `migrate.integration.spec.ts` applies all of
them to an empty database and checks the commands the server reports. The one
exception is the exact statement in `20260810211925`.
