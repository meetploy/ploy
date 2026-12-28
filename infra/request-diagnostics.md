# Request diagnostics (contract v1)

This describes how request diagnostics work. They are not customer request or billing data.

## Data flow and trust

Caddy creates a fresh `X-Request-Id` before cache handling and early responses. The handler creates an attempt ID, records request-time deployment ownership, and overwrites attribution response headers after application execution. Private resource facades capture correlation before the public request loses private headers. IDs convey no access rights.

Static dispatcher tail events have a native null script name; dynamically loaded applications have a native `d-<project>-<deployment>` identity. The events of loaded applications reach the tail worker through an entrypoint of their own, `UserWorkerTail`, so nothing in their console messages is read as a message of the dispatcher. Console messages and exception names never establish platform causality. Native application exceptions establish an application exception observation, not its root cause.

Only dispatcher/tail workers receive the private diagnostics binding. A private worker collector allowlists events and emits structured Node logs. Customer workerd stdout is deliberately excluded from diagnostic ingestion because its JSON lacks trustworthy emitting-script identity. Kubernetes NetworkPolicy restricts the collector to handler pods and managed Prometheus. The collector must not be exposed through an ingress, public service, or customer outbound binding.

Cloud Logging routes access records, stream warnings, private collector records, and selected managed-service records to a dedicated Pub/Sub subscription. The consumer checks GCP project, namespace, pod app, and container identity, allowlists fields again, and acknowledges only after persistence. Duplicate event IDs are harmless. Invalid records retain only the Pub/Sub message ID and a fixed reason. Transient persistence failures retry with 10–600 second subscription backoff for the seven-day retention window.

Caddy error logger headers are the caller's ORIGINAL headers, including a spoofed request ID. Never correlate `http.log.error*` from those headers. The separate immediate proxy metric still counts these errors. Trusted access fields establish whether an upstream response was received; native stream warnings have independently tested rewritten headers. Aborted streams can be absent from Caddy's completed-request counter, so attribution uses persisted access records for both numerator and denominator.

## Classification

`packages/shared/src/request-diagnostics.ts` owns the versioned allowlist and classifier. Response origin, failure category, confidence, and stream completion are independent. Services report fixed error codes; arbitrary messages, SQL, bodies, headers, tokens, and environment values are excluded.

A successful final response does not become a failed request because an earlier attempt or dependency failed. An application 500 remains an application response with unknown cause. A scoped dependency error provides suspicion; a trusted response boundary with an explicit causal event can confirm a platform dependency failure. Customer-isolate exceptions cannot prove dependency causality. An upstream body failure alone cannot distinguish an application stream error from a handler/network failure; it remains uncertain. Downstream disconnects have their own category. Missing and conflicting evidence remain visible.

`request_diagnostic` holds one mutable summary per external request, independent of `request_log` billing and analytics. Events preserve individual attempts. Scope is verified against the deployment/project/organization before customer exposure. The API uses the same persisted classifier result as monitoring; a late normal request log replaces a diagnostic-only row through `request_log_correlation`. Edge-only failures without verified ownership remain operations-only. Legacy logs remain unclassified.

Successes and unowned summaries expire after 24 hours; scoped failures follow request-log retention (free: 3 days; pro: 90 days; enterprise: 365 days; or the organization's own setting). Deleted tenants/projects are cleaned up. Cleanup continues when diagnostic producers are switched off. The additive migration adds only a nullable column to the historical request table; its correlation index is a separate new table.

A row in `request_log_correlation` is deleted in the same statement as its log. It can only be left behind if a retried stream entry meets the deletion of its own log, or if a log is deleted by hand. Such an orphan changes no result, because the API joins the link to the log, and takes under 200 bytes. The hourly sweep removes it once it is older than the longest retention of any organization (at least 365 days), plus the time the sweep needs to come round (144,000 links a day). Until then it stays. The sweep reads `request_log` only for links of that age.

## Metrics

Both five-minute and one-hour gauges come from one distributed-lock aggregation job every 60 seconds. Replicas serve the same Redis snapshot; dashboard queries use `max` across replicas. Snapshot age and ingestion watermark are separate: the watermark includes idle time and is not a measurement of backlog. Pub/Sub backlog age is shown separately. Request attribution panels and paging require both a snapshot and edge ingestion watermark younger than two minutes. Stale/missing attribution data is unavailable, never a healthy zero. Quiet ingress also makes request attribution unavailable; watermark age alone never pages. Pipeline health and service-attempt panels remain visible independently of ingress activity. Service charts count failed operations, not external failed requests.

## Validation

Run `pnpm test:unit`, `pnpm test:e2e`, `pnpm build`, `pnpm format`, `pnpm migrations:check`, and API client generation. The seeded Storybook RequestAttribution story covers light/dark views, confirmed and suspected dependency failures, application responses/exceptions, unavailable fields, and expanded evidence. Infra's `scripts/test-edge-monitoring.py` exercises the pinned Caddy image and actual Terraform-generated PromQL, including replica deduplication and stale/missing snapshots.

Run the native local streaming check from the Ploy repository root with `pnpm exec tsx infra/test-request-diagnostics.mts`, after end-to-end tests finish (their cleanup kills native runtimes). It compares disabled/enabled emission, verifies unbuffered chunks and delivery counts, and checks that an unavailable collector does not delay the response.
