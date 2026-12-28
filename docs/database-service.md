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

## When a database stops answering

`ploy-db` counts the statements it has sent to a database since the last answer. Any answer sets the count back to zero, however slow it is. That includes errors: an SQL error such as a constraint, and an HTTP error such as 403, 429 or 500. At 100 without a single answer, further statements are held back. The code is in `apps/db/src/statement-limit.ts`.

- **Statements are sent as they come while answers keep coming.** Slow reports, blocked writes and queries that always time out hold nothing back, as long as anything else gets an answer.
- **A burst of more than 100 on a quiet database** is sent in two parts: the first 100, and the rest at the first answer.
- **Every 2 s one more statement is sent** to a database at the limit, also while others are still running. It is the newest one whose query has not just timed out, because it can wait longest for its answer.
- **The first answer releases everything that waits**, in order of arrival.
- **A held back statement waits for as long as its caller does**, so it fails no earlier than one that was sent and got no answer. It is then never sent. The same goes for one whose caller hangs up.
- **What counts:** `prepare`, `exec`, `batch`, `migrate`, `dump`, each statement of a `multi` script, sampled query plans, and the second copy of a read. A batch or a script sent as one request counts once.
- **A connection that was given up counts too**, although nothing was sent. Otherwise a stall in which every connection hangs would open more and more of them.
- **What does not count:** a statement whose connection was refused or reset or that got a 502 or 503, which a gateway sends when it cannot reach the database. A 504 is a statement without an answer. One that got no answer in time is no longer counted after five minutes.
- Each database and each `ploy-db` replica counts for itself.

A database that answers nothing gets at most 250 statements from each replica in five minutes, whatever the load: the first 100, and then one every 2 s.

`DB_MAX_UNANSWERED_STATEMENTS` sets the limit. `off` removes it. An unusable value falls back to 100, and the service logs `Invalid DB statement limit configuration, using fallback` at the start.

A stall cannot always be told from slowness. In these cases statements of a working database can fail that would have been answered without the limit:

- More than 100 statements that all take longer than about 4.5 s are started, and nothing at all is answered before the first of them is done.
- After a stall, the database needs longer than about 3.5 s for each statement. The first ones may then have waited too long.
- More than 100 queries in a row time out while nothing else runs. The next query waits up to 2 s for its turn, or longer when the text of the slow ones is different every time.
- As many statements of any kind as the limit got no answer, and nothing follows them. Nothing finds out that the database is back, so a read among them that was lost gets no second copy. It fails once with a 503 after about 9.5 seconds, and the next query works at once.

What databases still share is the `ploy-db` process itself: its CPU, its memory (a waiting request keeps its body), and DNS lookups for new connections. Connections are pooled per database host without a common limit.

The readiness probe of a new database (`waitForTursoDatabaseReady`) is not counted. It runs before the first statement can.

## What is sent again

**Reads** (a single `SELECT`, the `EXPLAIN` of one, or a batch of only those) are sent at most twice:

- After a connection error, a reset, or a 502/503/504, the read is sent again after a short pause.
- After silence for the attempt limit, the read is sent again **next to** the first one, and the first answer wins. The first attempt is not cancelled, so a query that is slow but alive still has the whole budget.
- The second copy of a silent read counts as a statement of its own. For a database at the limit it waits for the next answer, and it is never the one that is sent every 2 s. If no answer comes in time, or less than 100 ms are left, the read ends with the result of the first attempt.
- When the server refuses the answer for lack of memory (`Resource exhausted: mem_hrana_response`, sent as HTTP 200 with the error in the body), a single `SELECT` is sent again after the same short pause. A batch is not, not even one of reads. If a second copy is already running, its answer is awaited instead. The refusal is an answer for the count of unanswered statements.
- Nothing is sent again for a caller that has hung up. A read that failed or was refused is not sent again with 500 ms or less left.

Anything the check is not sure about counts as a write, for example a query with a semicolon before its end.

**Writes** (everything else, including `WITH …`, `PRAGMA`, `exec`, and migrations) are sent once and may use the whole budget. A write is sent again only when the connection was never made (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `UND_ERR_CONNECT_TIMEOUT`), and only once. In every other case it may have been applied, and sending it again could apply it twice.

- A write whose time is up before it was sent is not sent.
- **A connection may take about 3 s**, DNS and TLS included, or a third of a longer budget, at most 10 s. Then the request is given up with `UND_ERR_CONNECT_TIMEOUT` and tried once more, reads and writes alike. A dump is included. If the second connection hangs too, a worker gets its error after about 7 s, and learns that nothing was sent.
- `ploy-db` knows that nothing was sent because Node reports when it is about to write a request to a connection (`undici:client:sendHeaders`). A request that is aborted before that is never written, even if its connection still comes about. As soon as Node has reported it, the outcome of a write without an answer is `unknown`. That includes a write on a kept connection that has died.
- A caller that hangs up does not cancel a write in flight. It runs to its end and its outcome is logged.

## What a caller sees

When Turso stays silent, `ploy-db` answers 500 with `X-Ploy-Error-Code: timeout`. If the statement was held back until its time was up, or no connection came about in time, it adds `X-Ploy-Db-Not-Sent: true`:

- **A worker** gets the same `PloyServiceUnavailableError` (503) as when the handler gives up. The message says so if a write may have been applied. `error.notSent` is `true` when the statement was not sent and can safely be repeated. The request is attributed as `dependency_timeout`.
- **Ploy Auth** calls from a worker get the same 503, without `notSent`: one call runs several statements.
- **State** calls get an error with the message.
- **The SQL console** shows the message in the result.
- **A deployment** fails with the message in its build log. A migration and its bookkeeping row commit together, so redeploying applies it only if it did not commit.

When the server refuses an answer for lack of memory, and a second request does not help or is not allowed, the caller gets 500 with `X-Ploy-Error-Code: internal` and the message of the server, `SQLITE_UNKNOWN` included. Only the log lines call it `DB_RESPONSE_MEMORY`.

`db service did not respond within 10000 ms` now means that `ploy-db` itself did not answer: it is down, overloaded, unreachable, or still provisioning a new database. A stalled Turso no longer causes it. This message comes from the handler, which does not know what was sent, so treat a write that fails with it as possibly applied. If `ploy-db` got the request, its `DB write` line has the outcome.

## Log lines

All are warnings from the `ploy-db` container and carry `databaseId`, `request_id`, `durationMs` (since the request arrived) and `budgetMs`.

| Message                   | Meaning                                                                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Retrying libSQL request` | A first attempt failed or stayed silent and a second was sent. `errorCode: ETIMEDOUT` is silence. `readOnly: false` is a write that never connected. |
| `DB write stalled`        | A write got no answer, or was never sent.                                                                                                            |
| `DB write abandoned`      | The caller hung up before the write was done.                                                                                                        |

Refused statements are not logged one by one. Instead there is one pair of lines per database:

| Message                        | Level | Meaning                                                                                                                                                      |
| ------------------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DB statements refused`        | warn  | The time of a held back statement was up, for the first time since the last answer. With the number of `unanswered` and `waiting` statements, and the limit. |
| `DB statements accepted again` | info  | The database answered. `refused` is the number of refusals, `durationMs` the time since the first of them.                                                   |

The metrics are listed in [platform-monitoring.md](platform-monitoring.md).

The two write lines carry the outcome:

| `outcome`   | `mayHaveCommitted` | Meaning                                              |
| ----------- | ------------------ | ---------------------------------------------------- |
| `unknown`   | `true`             | Sent, no answer. Check the data before repeating it. |
| `committed` | `true`             | Applied, but the caller was gone.                    |
| `rejected`  | `false`            | Turso answered with an error.                        |
| `not_sent`  | `false`            | Never reached Turso. Safe to repeat.                 |

A request that fails also logs `DB request failed` as an error, with `host`, `namespace` and `method`.

`not_sent` with `errorCode: UND_ERR_CONNECT_TIMEOUT` points at the network, DNS or TLS on the way to Turso, not at the database.

In all these lines `errorCode: DB_RESPONSE_MEMORY` means that the server refused the answer for lack of memory. Other errors that libSQL reports as `SQLITE_UNKNOWN` keep that code.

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
- Neither the time limits nor the limit on unanswered statements, which came later, removes this cause. A similar burst of writes can stall the database again.

**Why callers were not protected:** the limits did not fit together. `ploy-db` waited 30 s for a read and 120 s for a write, while the handler gave up after 10 s. The retry started 20 s after the caller had left, and a write that stalled for less than 120 s left no log line.

**Fixed by** the single budget above. A read is now repeated within the caller's 10 s, and every stalled or abandoned write is logged. If both attempts stall, or a write does, the caller still gets a 503.

**Found on the way:** the check that tells reads from writes could block a `ploy-db` process for minutes on a statement with about 35 leading comments. It now runs in linear time. We know of no case in production.
