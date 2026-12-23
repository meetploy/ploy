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

## What is sent again

**Reads** (a single `SELECT`, the `EXPLAIN` of one, or a batch of only those) are sent at most twice:

- After a connection error, a reset, or a 502/503/504, the read is sent again after a short pause.
- After silence for the attempt limit, the read is sent again **next to** the first one, and the first answer wins. The first attempt is not cancelled, so a query that is slow but alive still has the whole budget.
- Nothing is sent again for a caller that has hung up.

Anything the check is not sure about counts as a write, for example a query with a semicolon before its end.

**Writes** (everything else, including `WITH …`, `PRAGMA`, `exec`, and migrations) are sent once and may use the whole budget. A write is sent again only when the connection was never made (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `UND_ERR_CONNECT_TIMEOUT`). In every other case it may have been applied, and sending it again could apply it twice.

- A write whose time is up before it was sent is not sent.
- A caller that hangs up does not cancel a write in flight. It runs to its end and its outcome is logged.

## What a caller sees

When Turso stays silent, `ploy-db` answers 500 with `X-Ploy-Error-Code: timeout`:

- **A worker** gets the same `PloyServiceUnavailableError` (503) as when the handler gives up. The message says so if a write may have been applied. The request is attributed as `dependency_timeout`.
- **Ploy Auth** calls from a worker get the same 503.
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

**Cause of the stall:** most likely queued writes inside Turso. Turso's own analytics for that database, in 5-minute steps (UTC):

| Time  | Rows written | Rows read | p50     | p95    | p99     |
| ----- | ------------ | --------- | ------- | ------ | ------- |
| 23:25 | 412          | 444,919   | 0.27 ms | 36 ms  | 0.14 s  |
| 23:45 | 6,743        | 127,559   | 0.38 ms | 224 ms | 1.47 s  |
| 23:55 | 12,005       | 143,823   | 0.66 ms | 695 ms | 4.33 s  |
| 00:00 | 14,586       | 159,461   | 4.60 ms | 7.28 s | 21.03 s |
| 00:05 | 7,954        | 136,483   | 3.86 ms | 4.27 s | 23.51 s |
| 00:10 | 722          | 132,144   | 2.73 ms | 3.83 s | 22.60 s |
| 00:25 | 1,542        | 149,431   | 0.39 ms | 52 ms  | 0.27 s  |

- Latency rose with the rows written, not with the rows read. The slowness shows in Turso's own numbers, so it was not only on the way there.
- SQLite runs one write at a time. The most frequent single-row `INSERT` took 195 ms on average on 22 December and about 640 ms on 23 December up to 09:00, which fits writes waiting for each other.
- Turso shows no lock-wait metric, so the queue is a conclusion from these numbers, not a measurement.
- The time limits do not remove this cause. A similar burst of writes can stall the database again.

**Why callers were not protected:** the limits did not fit together. `ploy-db` waited 30 s for a read and 120 s for a write, while the handler gave up after 10 s. The retry started 20 s after the caller had left, and a write that stalled for less than 120 s left no log line.

**Fixed by** the single budget above. A read is now repeated within the caller's 10 s, and every stalled or abandoned write is logged. If both attempts stall, or a write does, the caller still gets a 503.

**Found on the way:** the check that tells reads from writes could block a `ploy-db` process for minutes on a statement with about 35 leading comments. It now runs in linear time. We know of no case in production.
