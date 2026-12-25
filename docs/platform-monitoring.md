# Platform monitoring plan

## Scope and rollout status

This is an implementation and operational rollout plan, not a production incident report. No production data was queried and monitoring was not enabled in production as part of this change. Application and infrastructure changes must be reviewed together before an operator enables collection.

The objective is a small, bounded operational signal for API, internal, DB, broker, builder, worker and sandbox services: HTTP failure ratios, completed platform operations, retry attempts, scheduler progress and process health. This is not customer traffic analytics or billing reconciliation.

## Event-based collection, not logs

Application code records counters directly at response completion and guarded operation state transitions. Metrics must not be derived from log lines, log severity, diagnostic sampling, free-text errors or customer payloads. Disabling `PLOY_DIAGNOSTICS_ENABLED` does not disable these counters; the collector's own flag controls its HTTP listener.

The in-process collector has no metrics SDK/exporter dependency. `startPlatformMetrics(): Promise<void>` starts a dedicated internal HTTP listener only when `PLOY_METRICS_ENABLED=true`. `PLOY_METRICS_LISTEN_PORT` defaults to `9464`; invalid configuration or a bind failure must fail open without affecting application traffic. `stopPlatformMetrics(): Promise<void>` is safe during startup and repeated shutdown. The listener serves only `GET /metrics` and must never be exposed through a public ingress.

Register `createPlatformMetricsMiddleware()` before every route and other middleware in each Hono application, including API's early product-analytics ingestion route. It awaits downstream handling, including Hono's error handler, and records only the final HTTP status. It does not read logs or request bodies. The exact paths `/`, `/livez`, `/readyz`, `/health`, `/healthz` and `/metrics` are excluded, independent of query strings and status, so dependency probes cannot dilute application failure ratios. Only GET and HEAD health probes are excluded; POST business requests, including legacy DB requests to `/`, are measured. Prefixes such as `/health/details` are not excluded.

For the DB service's time limits, retries and stall log lines, see [database-service.md](database-service.md).

DB starts its collector after the application listener boots. On SIGTERM or SIGINT it stops accepting requests, drains active HTTP requests and stops the collector before exiting; repeated signals do not interrupt that drain. Other services attach collection to their existing boot/shutdown lifecycle.

## Metric contract and cardinality

Only finite, reviewed label values are allowed:

- `ploy_platform_http_requests_total{status_class}`: `1xx` through `5xx`, with no path, method, URL, host, tenant or request labels.
- `ploy_platform_operations_total{kind,outcome}`: the fixed kinds listed below and outcomes `success` or `failure`.
- `ploy_platform_last_operation_timestamp_seconds{kind}`: Unix time of the last completed operation, or zero before the first completion. This is a progress gauge, not an event counter.
- `ploy_platform_metrics_heartbeat`: scrape-time Unix time, plus `process_uptime_seconds`, `process_resident_memory_bytes`, `process_external_memory_bytes` and `process_heap_bytes{state="used"|"total"}`.

Only the DB service adds these eight series, summed over all databases:

- `ploy_db_statements_total{outcome}`: statements `sent`, or `refused` because their database did not answer for as long as the caller could wait.
- `ploy_db_statements_open{state}`: statements that are `unanswered` since the last answer of their database, and those `waiting` for one.
- `ploy_db_statements_most_unanswered`: the most unanswered statements of one database. At the limit, its next statement waits.
- `ploy_db_response_memory_errors_total{outcome}`: statements, batches and migrations whose answer the server refused for lack of memory. A read that was sent twice counts once, as `retried_answered` or `retried_failed`; anything that was sent once counts as `not_retried`. See [database-service.md](database-service.md#what-is-sent-again).

Fixed operation kinds are `deployment`, `sandbox_create`, `sandbox_restore`, `sandbox_restore_attempt`, `cron`, `workflow`, `queue`, `cron_attempt`, `workflow_attempt`, `queue_attempt`, `background_task`, `cron_poll`, `workflow_poll`, `queue_poll` and `timer_poll`.

Never add organization/project/deployment IDs, database IDs, workflow/queue names, task names, exception messages, SQL, customer URLs or arbitrary actions as labels. Infrastructure adds bounded service/cluster/location identity and target identity needed to distinguish replicas. Do not ingest two copies of the same target through overlapping scrape configurations.

The retry and scheduler-progress contract exports **56 series per target**: 30 operation counters, 15 last-completion gauges, five HTTP counters and six heartbeat/process series. All are initialized, so idle operation kinds do not create a workload-dependent cardinality spike. At a **60-second scrape interval**, sample volume is predictable; do not add histograms or increase frequency without a new cost review. Target churn and built-in scrape metrics add further series.

### Outcome semantics

- **Deployment:** count only the process that wins the guarded transition into a successful or failed terminal deployment state. Cancellation is excluded from both outcomes and their denominator. Duplicate completion, timeout and interruption callbacks must not double-count a deployment.
- **Sandbox create:** count the manager's completed create lifecycle, not intermediate provider steps.
- **Sandbox restore:** count a manager's terminal recovery lifecycle, including recovery that falls back to creating a new sandbox. `sandbox_restore_attempt` separately counts physical provider restore calls; a failed attempt followed by successful fallback is not a terminal restore failure.
- **Cron/workflow/queue:** logical terminal completion is separate from dispatch/delivery attempts. A successful workflow dispatch or acknowledgement-pending response is not a completed workflow. Count the terminal database transition once; cancelled workflows are excluded.
- **Retries:** `_attempt` series describe physical work and may exceed logical operations. A retryable queue failure increments `queue_attempt{outcome="failure"}` but does not increment terminal `queue` failure until dead-lettering. A delivery whose broker stopped before recording a result is swept back once it is past its visibility timeout and 15 minutes after its claim; the sweep counts it the same way, as a `queue_attempt` failure, plus a terminal `queue` failure if that was its last attempt. Never sum attempt kinds into the logical-operation success denominator.
- **Background tasks:** record completion at the execution wrapper, independent of error logging. Do not label task names. Use this aggregate as a diagnostic signal, not a deduplicated business-operation total.
- **Scheduler loops:** `cron_poll`, `workflow_poll`, `queue_poll` and `timer_poll` record completed polling iterations, including successful empty polls. Their last-completion gauges detect stalled loops even without queued work; the collector heartbeat alone only proves the listener can answer.

Counters live in process memory and reset on restart. A crash may lose an in-flight operation or increments since the last scrape. These signals are not exactly-once durable accounting.

## Queries and alert policy

Use `sum(rate(...))`, calculating rate per target before aggregation so replica restarts are handled correctly. Do not compute `rate(sum(...))`, divide raw cumulative counters, or interpret a counter reset as a failure burst. Preserve component and cluster scoping in real dashboard queries.

Example per-component HTTP 5xx fraction:

```promql
sum by (component, cluster) (rate(ploy_platform_http_requests_total{status_class="5xx"}[5m]))
/
sum by (component, cluster) (rate(ploy_platform_http_requests_total[5m]))
```

Example per-component logical deployment failure fraction:

```promql
sum by (component, cluster) (rate(ploy_platform_operations_total{kind="deployment",outcome="failure"}[15m]))
/
sum by (component, cluster) (rate(ploy_platform_operations_total{kind="deployment"}[15m]))
```

Every ratio alert needs a minimum-volume condition over the same scope/window, for example:

```promql
sum by (component, cluster) (increase(ploy_platform_http_requests_total[5m])) >= 100
```

The threshold above is illustrative, not a production traffic estimate. Select ratio thresholds, minimum counts and sustained durations after a controlled baseline. Low-volume services need a separate sustained-failure policy rather than a misleading 100% ratio after one request. No traffic is not 100% availability, and a missing target is not zero errors.

For broker loop progress, compare `time()` to `ploy_platform_last_operation_timestamp_seconds` for the four `_poll` kinds, allowing for the configured polling interval, startup grace and scrape interval. A zero initial timestamp requires a startup grace check using process uptime. Alert only on services that own the loop; other services intentionally export zero for those kinds. Pair this with scrape-target absence/`up` checks and heartbeat freshness. Do not infer an idle deployment queue is stuck from an old deployment timestamp.

Keep terminal failure, attempt failure, stalled-loop, missing-target and process-memory panels separate. A retry storm may coexist with an acceptable logical success rate and still warrant investigation.

## Infrastructure counterpart

The corresponding infrastructure change is [polarlightsllc/infra pull request 1715](https://github.com/polarlightsllc/infra/pull/1715). It supplies internal scrape configuration, discovery/target labels, access restrictions, dashboards and alert definitions. Review the final application metric names and component labels against that change before enabling either side.

Rollout checklist:

1. Run focused collector, middleware and operation-outcome tests, plus the normal build/unit checks. Confirm application response status and shutdown behavior are unchanged with collection disabled.
2. In an isolated local or staging environment, enable one owned target, validate `/metrics` output and a 60-second scrape interval, then exercise success, handled failure, not-found, cancellation, retry and restart cases. Use only synthetic/seeded data.
3. Ensure the dedicated metrics port is reachable only by the collector. Do not add a public ingress or customer worker binding. Confirm there is exactly one scrape configuration per target.
4. Review target count, actual active-series count and the first observed ingestion bill. Deploy dashboards with alerts initially non-paging; tune minimum-volume and startup/stall grace periods before paging.
5. Enable other services incrementally with explicit operator approval. Verify process restarts, missing targets and scheduler stalls remain distinguishable from application failures.
6. Roll back by disabling `PLOY_METRICS_ENABLED` and removing the corresponding scrape/alert configuration. This must not require a data migration or change customer request handling. Counters are ephemeral; do not backfill them from customer logs.

### Illustrative ingestion cost

At 56 exported series, 30 continuously scraped targets and one scrape every 60 seconds for a 30-day month:

```text
56 × 30 × 43,200 = 72,576,000 samples/month
72.576 million × $0.06/million = approximately $4.35/month
```

The `$0.06` first-tier sample-ingestion rate comes from [Google Cloud Observability pricing](https://cloud.google.com/stackdriver/pricing). This is an assumption-based ingestion-only example, **not a measured production estimate or a complete bill**. It excludes built-in scrape series, target churn, query/read charges, alerting and other observability services. Recheck current pricing and the deployed active-series count before approving rollout.
