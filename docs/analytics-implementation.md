# Product analytics implementation and rollout

This is an implementation ledger, not a claim that the entire analytics roadmap is finished. The user-authorized generic brief is the scope reference: the discussion lane's full architecture was not available at implementation time. No production queries, migrations, configuration changes, or deployments are part of this change.

## Separate products and trust boundaries

- **Request analytics** remain the zero-instrumentation request/hourly aggregation APIs and screens. They separate traffic from people without cookies or a client script; see [Request analytics: traffic, pageviews, visitors and sessions](#request-analytics-traffic-pageviews-visitors-and-sessions).
- **Customer product analytics** have their own opt-in configuration, versioned ingestion, project credentials, retained event history, queries, SDK and dashboard. They do not use Ploy's own-dashboard PostHog telemetry. There is no forwarding to PostHog or another analytics vendor.
- Publish-only browser keys are intentionally public and are not proof that a visitor, event, geographic location, or consent statement is genuine. Exact origin allowlisting limits browser use; it is not authentication of a human. Server keys reject browser Origin headers and do not authorize management, identity impersonation, or revenue facts.
- Project scope comes from credentials or verified deployment configuration, never an event's project/user/group/organization fields. Dashboard reads require project membership; management mutations require organization owner/admin authorization. Destructive controls require explicit `DELETE` confirmation on both server and UI.

## Storage decision and provider evidence

The initial adapter uses existing PostgreSQL with explicit low admission/query limits and no sampling. It is **not** an unlimited warehouse. Monthly project budgets survive analytics deletion/recreation. Project pseudonym keys and revenue signing secrets use the existing context-bound encrypted-secret storage and key-rotation scanner; secret keys are not exposed by configuration reads. Indexed expiry, bounded cleanup, statement timeouts, transaction-scoped project locks and Redis admission control bound work; unavailable admission control fails closed. Queries exceeding the adapter's 50,000-row or 16 MiB logical-JSON-plus-overhead bound fail rather than return an apparently complete sample. Byte admission and row materialization share a repeatable-read, read-only transaction; compressed database storage size is not mistaken for decompressed application memory.

Official provider documentation checked during implementation (2026-11-01):

- [Analytics Engine limits](https://developers.cloudflare.com/analytics/analytics-engine/limits/): 20 blobs, 20 doubles and one index per point; 16 KiB combined blobs; 96-byte index; 250 points per invocation; three-month retention.
- [Analytics Engine sampling](https://developers.cloudflare.com/analytics/analytics-engine/sampling/): adaptive sampling at write and query time. This cannot serve as the authoritative unsampled identity, ordered-funnel or financial ledger.
- [Pipelines limits](https://developers.cloudflare.com/pipelines/platform/limits/) redirects to the provider's Basin Pipelines documentation: 20 streams, sinks and pipelines per account; 5 MB ingestion request; 1 GB/s per stream. Those limits alone do not establish query freshness, exact identity joins, deletion behavior or delivery guarantees for this product.
- The attempted R2 SQL limits URL returned 404; no limits or capabilities from that page are assumed. There is no unverified dependency on that service.

The store boundary and versioned SDK wire format leave room for an unsampled warehouse adapter without changing customer event names. Selecting and operating a second warehouse, archival lake, distributed query service or external connector remains a separate stage.

## Capability ledger

| Stage | This change | Deliberately not represented as complete |
| --- | --- | --- |
| Request analytics | Cookieless pageviews, daily unique visitors, 30-minute sessions and bounce rate from edge request metadata | Cross-day or cross-device people; data-center IP bot lists; recounting history recorded before this method |
| Generic event capture | Explicit browser consent, cookie-free anonymous SDK, server SDK, stable retry IDs, bounded batches, registered arbitrary event names and scalar property schemas, versioning and redaction | Automatic capture of arbitrary DOM/input values; unrestricted schema/property growth |
| Acquisition | Normalized path, referrer host, UTM fields, declared country/device; no raw IP, full query string or user-agent storage | Cryptographically verified country/device; fingerprinting; cross-device human identity |
| Identity | Separate opt-in Ploy Auth adapter and narrow live-session verification transport; project/purpose-separated pseudonymous actor IDs; revoke invalidates consent and pending grants | Retroactive anonymous-history merging, cross-device aliases, unverified client user IDs; group/org identity where Auth has no verified membership model |
| Behavioral queries | Ordered funnels, explicit conversion windows, UTC calendar retention, property filters/breakdowns and evaluated cohort definitions over bounded retained unsampled history | Saved/scheduled cohorts, activation destinations, arbitrary nested warehouse SQL, journeys over data outside retention or observation bounds |
| Revenue | Dedicated signed server bridge, strict normalized purchase/subscription/refund facts, transactional webhook inbox/outbox, idempotent projection, per-currency integer-minor-unit reporting | Native payment-provider connectors, assumed browser purchase truth, exchange rates, invented MRR/ARR, tax/accounting reconciliation |
| Privacy | Disabled-by-default collection, schema allowlisting/redaction, pseudonyms, per-project retention, bounded expiry cleanup, scoped management/deletion and consent revocation | A universal PII detector; retroactive individual erasure workflow; legal compliance certification |
| Reliability and cost | Best-effort browser bot screening, no statistical sampling, query completeness checks, live/history views, hard event/rate/body/cardinality/retention/query limits | Guaranteed bot exclusion, delivery from blocked/offline clients, infinite retention/throughput, cross-tenant availability guarantees under global load shedding |
| Portability | Stable generic SDK, JSON export and CLI reads, storage adapter boundary, signed revenue bridge | Continuous outbound connectors, complete bulk archive/backfill/resumable export, vendor-specific integration certification |

## Request analytics: traffic, pageviews, visitors and sessions

Request analytics follow the server-side equivalents of Plausible, Fathom, Pirsch and Cloudflare Web Analytics:

- **Requests** are all traffic: assets, API calls, prefetches, bots, service-binding calls and jobs.
- **Pageviews** (`isPageviewRequest()` in `@meetploy/shared`) are successful `GET` HTML document navigations (`Sec-Fetch-Dest: document`, `Sec-Fetch-Mode: navigate` where sent) or Next.js client navigations (`RSC: 1`). Prefetch/prerender (`Sec-Purpose`, `Purpose`, `X-Purpose`, `X-Moz`, `Next-Router-Prefetch`), bot or HTTP-client user agents, requests without `Accept-Language`, and internal calls are excluded.
- **Visitors** are `HMAC-SHA256(daily salt, host, IP, user agent)`, unique per site per UTC day. The salt is random, stored only in Redis and expires after two days, so hashes cannot later be linked to an IP or across days. Multi-day ranges sum daily uniques, as Plausible does. Same browser behind one NAT merges; a changed IP or user agent splits.
- **Sessions** end after 30 minutes without a pageview, in event time. A session active at UTC midnight continues under the new day's hash while the visitor counts again for the new day. **Bounce rate** is the share of sessions with one pageview.

Ingest classifies each request and keeps per-visitor state in Redis (`analytics:visitor:<hash>`, expiring an hour after its UTC day). The aggregator only counts flags (`new_visitor`, `session_pageview`), so counts stay additive in hourly buckets. If Redis is unavailable, the pageview is kept without visitor or session attribution. Hourly buckets written before this method used per-deployment hourly hashes and are not recomputed.

## Important semantics

### Consent and identity

Anonymous collection starts only after the host application explicitly grants consent. The default SDK keeps IDs and pending events in memory, not cookies/localStorage. Revocation clears pending events and identity state; resetting rotates anonymous identity. HTTP delivery admitted before revocation may finish committing afterward and cannot be recalled by aborting a request. Revocation prevents subsequent admission; it is not a distributed rollback of an in-flight Redis/PostgreSQL transaction.

Verified identity is a separate opt-in integration, not a privilege of a server analytics key. The trusted Auth transport verifies a live, unrevoked, email-verified session and pins the project from deployment configuration. Short-lived, single-use grants are tied to an explicit, bounded consent generation. Revocation invalidates pending grants across the session. Customer worker service bindings cannot invoke the browser-consent transport.

Historical anonymous events are not rewritten or aliased. Queries distinguish verified and anonymous actor namespaces. One person may therefore contribute multiple pseudonymous actors; screens must not call those actors distinct people. Previously collected events survive consent revocation only until configured retention or authorized project analytics deletion; revocation is not an individual historical-erasure API.

### Accuracy and time

`exact` describes deterministic computation over the retained, unsampled stored history supplied to the query engine. It is not proof that the SDK delivered every real-world event or that a pseudonymous actor is a human. Funnel entry and observation windows must be complete; immature retention periods remain unknown, not zero. All interval semantics are UTC and range ends are exclusive.

PostgreSQL timestamp-without-time-zone parameters require care on non-UTC hosts. Raw SQL uses ISO UTC strings, rather than driver-serialized native Dates, for retention boundaries. A non-UTC probe demonstrated that a native Date parameter otherwise shifts the cutoff by the process offset.

### Revenue bridge and integrations

The bridge signs normalized server facts with a dedicated source secret and bounded timestamp tolerance. The merchant's trusted adapter must verify the upstream provider webhook before forwarding it. A valid bridge signature authenticates that adapter; it is **not** built-in verification of a Stripe/Paddle/other provider signature. Browser/server custom events never enter the authoritative financial projection merely because they use a purchase-like event name.

The durable inbox and outbox are committed together before acknowledgement. A locked worker job is scheduled every 15 seconds when enabled, with at-least-once projection semantics rather than a latency guarantee; projection can retry after crashes, and unique source/event identifiers prevent counting a retained fact twice. Reusing an event ID with different exact signed body bytes is a conflict, including changed whitespace. Deduplication and conflict detection cover retained history only: inbox and facts expire under project retention, so expanding retention after a purge can admit an old fact again. This is not a lifetime accounting ledger. Reporting preserves currency boundaries and integer minor units; refunds do not depend on a purchase arriving first. Subscription changes are ordered by event time, not arrival order, and are not an inferred recurring-revenue metric.

Revenue sources require an organization owner/admin and explicit acknowledgement of a lawful basis for server financial facts; they are not implicitly enabled by browser opt-in. Source signing secrets are encrypted at rest and returned only once at creation or rotation. Rotation, revocation and deletion require typed `DELETE`; revocation keeps retained facts, while source deletion removes its inbox, outbox and facts. Raw upstream webhooks, arbitrary properties and personal-data fields are not stored. Use opaque non-PII event/reference identifiers; external references are hashed. The 4 KiB body bound, five-minute signature tolerance, per-project rate limit and shared monthly event budget fail closed. The API enforces current project retention even before bounded cleanup runs.

### Limits and operations

Read the shipping validation constants and configuration API for enforced limits. The initial defaults are 10,000 events/project/month (maximum 50,000), retention 30 days (maximum 30), 20 events/16 KiB per ingestion batch, 100 registered event schema versions, 20 properties per event schema, 200 distinct values per acquisition dimension/month and a 50,000-event/16 MiB logical-data query bound. Bounded exports indicate truncation; narrowing the time range is required when the export cap is reached. Limits are operational safeguards, not advertised plan entitlements or billing prices.

Redis rate/cardinality controls and project budgets are shared by browser and server delivery. Retries preserve event IDs; duplicate committed events do not increase event budgets. Rate-limits and global load shedding can still reject legitimate traffic, including during abuse, and SDK queues are bounded rather than a durable client-side delivery guarantee.

## Rollout and verification

Apply generated migrations through the normal deployment workflow before enabling API/worker support. New analytics configuration defaults disabled and verified identity defaults disabled. There is no backfill of historical customer request logs into product events. Roll out the API, worker maintenance/projection and trusted Auth transport together before enabling identity. Do not advertise the deferred capabilities above. The new SDK is publication-ready source, not an already published npm release: configure npm trusted publishing and register/run its release job through the normal release workflow before telling customers to install it. No registry publication or publishing-workflow change is performed here.

Run root formatting/build, generated API clients, migration conflict checks, scoped unit/integration tests, permission/privacy/consent/deduplication tests and relevant split-image/runtime smoke checks. Screenshot evidence uses only the isolated local synthetic stack, with matching existing-screen before/after captures in light and dark themes. Final verification results and any environmental blockers belong in the PR body, not inferred from this ledger.
