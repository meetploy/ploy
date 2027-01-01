# Database migrations at startup

With `RUN_MIGRATIONS=true` the API applies pending migrations before it listens.
`runMigrations()` in `packages/db/src/migrate.ts` bounds how long that can hold
up a live database.

## Waiting for locks

While a migration waits for a table lock, every later query on that table waits
behind it, reads included. So the migration connection never waits long:

- The server cancels a lock wait after 2 seconds. This is set after connecting
  and replaces any `lock_timeout` from `DATABASE_URL`, the role or the database.
  Other connections keep their own settings. There is no option to change it.
- After such a cancel the transaction is rolled back, the connection is closed
  and the run starts again 2 seconds later, at most 4 times.
- Blocked on one lock, a run gives up after about 14 seconds. The API then exits
  with the original error and nothing applied; the next start tries again. Keep
  the startup allowance of the liveness probe above this.
- Only a lock timeout (`55P03`) reported by the server is retried. Lost
  connections, a failed commit or rollback and every other error fail at once.

Instances that start together take turns through an advisory lock, and the later
one finds nothing left to apply. That wait has the same limit.

The limit is per lock. It does not shorten a statement that already has its
lock, such as checking a new constraint against a large table. It also relies on
one server session, so `DATABASE_URL` must not point to a pooler that shares
sessions between transactions.

## Writing migrations

All pending migrations run in one transaction, and the retry depends on that. A
migration must not contain `COMMIT`, `ROLLBACK` or similar, and must not change
`lock_timeout`; `migrate.spec.ts` checks this. The only exception is
`20260810211925_empty_dreaming_celestial`, which raises the limit to 10 seconds
for the rest of the run that applies it.

## When a start fails on a lock

1. Check that `drizzle.__drizzle_migrations` has either none or all of the new
   migrations.
2. Find what holds the lock in `pg_stat_activity` and `pg_locks`, usually a long
   or idle transaction. Let it finish.
3. Start one API instance again.
