# AI Gateway Billing

A primitive but complete POC of running a high-throughput, OpenAI-style
inference gateway on Ploy where **billing never becomes a write bottleneck**.

It demonstrates the pattern platforms like [llmgateway](https://llmgateway.io)
use — cached hot path, append-only usage log, time-batched credit settlement —
adapted to Ploy's SQLite (`db`), Redis (`cache`), and second-granularity `cron`
bindings.

## The problem

An inference gateway at 100+ req/s cannot debit an organization's balance once
per request: every request would contend on the same `credits` row, and the row
writes serialize into a latency cliff. You need to bill **eventually and in
bulk** while keeping the request path lock-free.

## The design

```
request  ──▶  worker.fetch
              ├─ auth + balance:  CACHE.get(key:<token>)   (miss → 1 DB read, repopulate)
              ├─ gate:            reject if cached credits <= 0   (approximate, lock-free)
              ├─ "call provider": synthesize reply, compute tokens + cost
              └─ ctx.waitUntil(   INSERT INTO request_log ... )   ← only durable write, off response path

BILLING_TICK cron ("*/10 * * * * *", every 10s)  ──▶  worker.scheduled
              1. claim:     UPDATE request_log SET processed_at=?
                            WHERE id IN (SELECT id ... WHERE processed_at IS NULL LIMIT 500)
                            RETURNING org, key, cost           ← atomic claim+read (single-writer SQLite)
              2. aggregate: sum cost per org / per key in memory
              3. settle:    DB.batch([ UPDATE organization SET credits_micro = credits_micro - ? ...,
                                       UPDATE api_key      SET usage_micro   = usage_micro   + ? ... ])
                                                                ← one atomic txn, one write per org
              4. refresh:   CACHE.set(key:<token>, freshBalance)
```

Net effect: **N inference requests → N cheap appends + 1 org-row write per 10s
tick**, instead of N contended balance writes.

## Why this works on Ploy today

- **Second-granularity cron.** The `"*/10 * * * * *"` schedule in `ploy.yaml` is a
  six-field cron (the leading field is seconds). Minute-granularity cron would
  cap settlement latency at 60s; seconds granularity gives a tight 10s loop
  without needing a durable timer or any bootstrap code.
- **No interactive transactions needed.** SQLite has a single writer, so
  `UPDATE ... RETURNING` claims-and-reads a batch atomically — the role
  `SELECT ... FOR UPDATE SKIP LOCKED` plays on Postgres. `db.batch()` gives the
  atomic multi-row settlement.
- **Overlap-safe.** If a tick runs long and the next one starts before it
  finishes, the claim step hands each log row to exactly one tick, so they
  settle disjoint batches — no double-charging, no distributed lock required.

## Tradeoffs (intentional, documented)

- **Eventually-consistent credits.** The gate reads a cached balance
  (`BALANCE_CACHE_TTL_SECONDS`), so an org can overspend slightly before a tick
  settles. This is the standard gateway tradeoff; tighten the TTL or add a
  cached decrement to reduce the window.
- **Claim-then-settle.** A log is marked `processed_at` at claim time; if the
  settle write then failed, that batch's cost would be dropped. A production
  build would use a separate `claimed_at` column and only stamp `processed_at`
  after a successful settle. Kept single-column here for clarity.

## Try it

```sh
# Fire an inference request (billed later, in bulk)
curl -X POST http://localhost:PORT/v1/chat/completions \
  -H 'authorization: Bearer sk-demo' \
  -H 'content-type: application/json' \
  -d '{"model":"demo-model","prompt":"hello world"}'

# Watch pendingLogs rise instantly, credits_micro drop every ~10s
curl http://localhost:PORT/usage
```

The database is seeded with one org (`org_demo`, $5.00 of credits) and one key
(`sk-demo`).
