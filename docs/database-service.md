# Database service: time limits and stalls

`ploy-db` (`apps/db`) is a thin HTTP proxy between Ploy and libSQL/Turso. This page covers how long a request may take, what is sent again, what a caller sees when the database stalls, and how to read the log lines.

It applies to Turso storage. On `basic` storage the service runs SQLite in its own process, so there is no upstream to wait for.

## One budget per request

Every caller sends the time it is willing to wait in the `X-Ploy-Db-Budget-Ms` header, and aborts its own call after the same time. `ploy-db` derives all its limits from that number, so it answers before the caller gives up. The budgets and the arithmetic live in one file, `packages/shared/src/db-budget.ts`. Change a limit there, never in a caller.

| Budget        | Value | Used by                                                                                                         | `ploy-db` answers within | Silent read is sent again after |
| ------------- | ----- | --------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------- |
| `worker`      | 10 s  | A customer worker's `env.DB` call, set by the handler                                                           | 9.5 s                    | 4.5 s                           |
| `platform`    | 9.5 s | Broker (state bindings) and internal (Ploy Auth), which themselves answer a worker that waits 10 s              | 9 s                      | 4.25 s                          |
| `console`     | 30 s  | API: SQL console, table browser, user import, database reset. Also first-use table setup by broker and internal | 29.5 s                   | 14.5 s                          |
| `longRunning` | 300 s | Builder and migrator: customer migrations, auth schema                                                          | 299.5 s                  | 15 s                            |

- `ploy-db` keeps 500 ms of each budget back for its answer to travel.
- The rest, minus a pause of at most 500 ms, is split between two read attempts, capped at 15 s each.
- The builder's readiness probe for a new database declares 90 s, because the service holds a new database's first query until it is provisioned.
- The handler overwrites the header, so a worker cannot extend its own limit.
- A request without the header gets 10 s on the worker route (`/runtime/…`) and 300 s on the platform route.
- Everything one request runs shares its deadline, including each statement of a `multi` script. A sampled query plan gets half a second at most.
- Broker and internal apply `platform` to each query, not to the whole request. An auth request that runs several queries during a stall can still outlast the worker's 10 s.
- `DELETE /databases/:id` and `GET /backup/oldest-restore-point` call the Turso platform API and are not covered by the budget.

## How many statements are open

`ploy-db` keeps at most 12 statements open per database. The next 100 wait in line, in order of arrival, and the rest are refused. The code is in `apps/db/src/statement-places.ts`.

| Variable                          | Default | Meaning                                                                                             |
| --------------------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `DB_MAX_OPEN_STATEMENTS`          | `12`    | Open statements per database and `ploy-db` replica. `off` removes the limit; nothing else does.     |
| `DB_MAX_WAITING_STATEMENTS`       | `100`   | Statements in line per database and replica.                                                        |
| `DB_UNANSWERED_STATEMENT_HOLD_MS` | `60000` | How long a statement that `ploy-db` stopped waiting for still counts as open. At most five minutes. |

A missing value, zero, a negative number, or anything that is not a whole number falls back to the default. The service logs `Invalid DB statement limit configuration, using fallback` at the start.

- **Every statement needs a place:** `prepare`, `exec`, `batch`, `migrate`, `dump`, each statement of a `multi` script, sampled query plans, and the second copy of a read. A batch or a script sent as one request takes one place.
- **Replicas count for themselves.** Two replicas can have 24 statements open on one database.
- **Waiting counts against the budget** and uses up at most half of what is left of it. A worker's statement waits up to 4.75 s. Whoever gets no place by then is refused.
- **Callers with a budget above 10 s get at most half of the places and of the line** (dashboard, API, deployments, first-use table setup), so the app always has the other half.
- **A statement that got no answer keeps its place** for the hold time, because the database may still be working on it. This covers time limits, reads that lost against their second copy, and a query answered with a 504. A connection that the other side closed or refused gives its place back at once.
- **Slow statements do not close a working database.** When the database answers a statement within 2 s, everything it has left open for longer than that is slow by itself, whether somebody still waits for it or not. Those statements together count for at most half of the places. In all, never more than four times the limit (48) are open per replica.
- **Without quick answers every open statement counts in full.** Once all places are held by statements that got no answer, one statement at a time goes out to find out whether the database is back (one for the app, one for callers with a budget above 10 s). The first quick answer opens the other places. While a database answers nothing at all, this comes to about 25 open statements per replica within the hold time.
- **A caller that hangs up while waiting** leaves the line, and its statement is never sent.
- Each database has its own places and line, and is forgotten when it is idle.

Choosing a limit: `open statements = statements per second x seconds per statement`. 12 places carry 400 statements per second at 20 ms, or 100 per second at 100 ms, per replica.

What databases still share is the `ploy-db` process itself: its CPU, its memory (a waiting request keeps its body), and DNS lookups for new connections. Connections are pooled per database host without a common limit.

The readiness probe of a new database (`waitForTursoDatabaseReady`) is not counted. It runs before the first statement can.

## What is sent again

**Reads** (a single `SELECT`, the `EXPLAIN` of one, or a batch of only those) are sent at most twice:

- After a connection error, a reset, or a 502/503/504, the read is sent again after a short pause.
- After silence for the attempt limit, the read is sent again **next to** the first one, and the first answer wins. The first attempt is not cancelled, so a query that is slow but alive still has the whole budget.
- The second copy of a silent read needs a free place of its own. It is not sent while statements wait in line, while another statement of the same database is held without an answer or has been silent for as long, or while slow statements take up half of the places. A statement that is known to be slow by itself does not count as silent.
- Nothing is sent again for a caller that has hung up.

Anything the check is not sure about counts as a write, for example a query with a semicolon before its end.

**Writes** (everything else, including `WITH …`, `PRAGMA`, `exec`, and migrations) are sent once and may use the whole budget. A write is sent again only when the connection was never made (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `UND_ERR_CONNECT_TIMEOUT`). In every other case it may have been applied, and sending it again could apply it twice.

- A write whose time is up before it was sent, or that gets no place, is not sent.
- A caller that hangs up does not cancel a write in flight. It runs to its end and its outcome is logged.

## What a caller sees

When Turso stays silent or a statement is refused, `ploy-db` answers 500 with `X-Ploy-Error-Code: timeout`. A statement that got no place, or whose time was up before it was sent, adds `X-Ploy-Db-Not-Sent: true`:

- **A worker** gets the same `PloyServiceUnavailableError` (503) as when the handler gives up. The message says so if a write may have been applied. `error.notSent` is `true` when the statement was not sent and can safely be repeated. The request is attributed as `dependency_timeout`.
- **Ploy Auth** calls from a worker get the same 503, without `notSent`: one call runs several statements.
- **State** calls get an error with the message.
- **A queue message** is tried again after 20 s on top of the usual delay when its statement was refused, unless the handler asks for something else. A refusal is quicker than a timeout, and without the longer pause the message would run out of attempts sooner.
- **A workflow step** counts a refused attempt as 13 s long, for the same reason. The handler answers 503 as after a timeout.
- **Timers and crons** behave as after a timeout.
- **The SQL console** shows the message in the result.
- **A deployment** fails with the message in its build log. A migration and its bookkeeping row commit together, so redeploying applies it only if it did not commit.

`db service did not respond within 10000 ms` now means that `ploy-db` itself did not answer: it is down, overloaded, unreachable, or still provisioning a new database. A stalled Turso no longer causes it. This message comes from the handler, which does not know what was sent, so treat a write that fails with it as possibly applied. If `ploy-db` got the request, its `DB write` line has the outcome.

## Log lines

All are warnings from the `ploy-db` container and carry `databaseId`, `request_id`, `durationMs` (since the request arrived) and `budgetMs`.

| Message                   | Meaning                                                                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Retrying libSQL request` | A first attempt failed or stayed silent and a second was sent. `errorCode: ETIMEDOUT` is silence. `readOnly: false` is a write that never connected. |
| `DB write stalled`        | A write got no answer, or was never sent.                                                                                                            |
| `DB write abandoned`      | The caller hung up before the write was done.                                                                                                        |

Refused statements are not logged one by one. Instead there is one pair of lines per database:

| Message                        | Level | Meaning                                                                                                                                     |
| ------------------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB statements refused`        | warn  | The first refusal, with the places that are `open`, how many of them are `unanswered`, the statements `waiting`, and both limits.           |
| `DB statements accepted again` | info  | No refusal for 10 s and a place is free. `refused` is the number of refusals, `durationMs` the time between the first and the last of them. |

The metrics are listed in [platform-monitoring.md](platform-monitoring.md).

The two write lines carry the outcome:

| `outcome`   | `mayHaveCommitted` | Meaning                                              |
| ----------- | ------------------ | ---------------------------------------------------- |
| `unknown`   | `true`             | Sent, no answer. Check the data before repeating it. |
| `committed` | `true`             | Applied, but the caller was gone.                    |
| `rejected`  | `false`            | Turso answered with an error.                        |
| `not_sent`  | `false`            | Never reached Turso. Safe to repeat.                 |

A request that fails also logs `DB request failed` as an error, with `host`, `namespace` and `method`.

```text
resource.type="k8s_container"
resource.labels.container_name="ploy-db"
jsonPayload.msg=("Retrying libSQL request" OR "DB write stalled" OR "DB write abandoned")
```

During a stall:

1. Group the lines by `databaseId`. One database points at that database or its load. Many point at Turso or the network.
2. Many `Retrying libSQL request` lines without `DB request failed` mean the retries are working.
3. For `mayHaveCommitted: true`, follow `request_id` to the caller and check the row before anyone repeats the write.
4. Expect the service's 5xx rate to rise. Before December 2026 it stayed near zero during a stall, because callers left before the service answered.

## Incident: 22/23 December 2026

One customer database on Turso stalled from 23:50 to 00:04 UTC.

|                                         |                                                                                                      |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Failed API requests                     | 69, answered 503 with `db service did not respond within 10000 ms` (23:50:53 to 00:04:10)            |
| Failed cron runs                        | 6, same timeout                                                                                      |
| Same error in the 2.5 days before       | 18                                                                                                   |
| `ploy-db` retries                       | 13, all reads, all `ETIMEDOUT`, all for that database                                                |
| The same retries in the 2.5 days before | 86, on 5 databases: single reads that stay silent for 30 s are routine, not limited to this incident |
| `ploy-db` health                        | Both pods up, under 0.1 CPU core, almost no 5xx                                                      |

**Cause of the stall:** not known. It was behind `ploy-db`, in Turso or on the way to it. Turso's own metrics for the window have not been checked. Load on the database rose at the same time (from about 5 to 25 requests per second), and slow or queued writes are a possible explanation, not a confirmed one.

**Why callers were not protected:** the limits did not fit together. `ploy-db` waited 30 s for a read and 120 s for a write, while the handler gave up after 10 s. The retry started 20 s after the caller had left, and a write that stalled for less than 120 s left no log line.

**Fixed by** the single budget above. A read is now repeated within the caller's 10 s, and every stalled or abandoned write is logged. If both attempts stall, or a write does, the caller still gets a 503.
