# Optional Web Analytics: rollout and rollback

Web Analytics is a separate, opt-in browser-event pipeline. Existing request logs and Traffic aggregation remain unchanged. Enabling the feature does not turn request counts into browser pageviews, and the two sources must never be added together.

## Product and privacy contract

- Off by default. Organization owners/admins can enable it per project and choose automatic HTML injection or a manual first-party script snippet. Members can read their project's reports but cannot change collection settings or erase data.
- Automatic injection must preserve the site's CSP, response streaming and content encoding. Unsupported or restrictive responses stay untouched; the manual snippet is the fallback. Do not change a customer's CSP to force tracking to work.
- No cookies, browser storage or persistent client identifier. The browser reports navigation events; trusted server metadata supplies the source IP and user agent for an ephemeral, daily, project-scoped HMAC.
- Salts live only in Redis, expire on an absolute UTC schedule and are not cached in process memory. Yesterday's salt is read only during a short midnight session-continuation grace; it must not be recreated.
- Web Analytics tables do not store raw IPs or raw user agents. This does not change the separate operational request-log retention policy: do not claim that all platform logs are anonymous or IP-free.
- Estimated visitors are distinct daily identifiers with an event in the selected range, including returning visitors first seen before that range. A multi-day result is not a count of distinct people across those days.
- Sessions use a 30-minute inactivity window. Session counts, bounce rate and duration belong to sessions that started in the selected range, including subsequent engagement outside its boundary. Time-series visitor buckets are not additive distinct totals.
- Browser beacons are estimates, not proof of a human. JavaScript blockers, browser opt-outs, network failures and spoofed clients affect counts. Do not promise legal consent exemptions simply because cookies are absent.

## Admission controls

The collector defaults to 6,000 pageview beacons per project per minute and 60 per estimated visitor per minute. These are abuse-protection thresholds, not plan entitlements. Operators can override them with positive integer `WEB_ANALYTICS_SITE_EVENTS_PER_MINUTE` and `WEB_ANALYTICS_VISITOR_EVENTS_PER_MINUTE` values. No environment change is needed for the default-off rollout.

## Trusted proxy prerequisite

Native socket metadata is a peer endpoint, not automatically a visitor IP. Direct mode removes its ephemeral port. Behind a reverse proxy, set the handler-only `WEB_ANALYTICS_TRUSTED_PROXY_CIDRS` to the verified proxy source CIDRs; default is no trust. Only matching peers may supply a single bare canonical `X-Real-IP`, which the proxy must overwrite. Missing/malformed trusted metadata drops the beacon; arbitrary `X-Forwarded-For` is ignored. Restrict the public listener to those proxies; never infer trust from private addressing alone.

For hosted us-central1, [infra PR #1686](https://github.com/polarlightsllc/infra/pull/1686) supplies the regional binding alongside the existing Caddy overwrite and public-listener NetworkPolicy. Confirm that prerequisite has actually rolled out before shipping the dependent app image. Other regions must configure their own verified CIDRs.

## Pre-merge gates

1. Generate and review an additive migration containing only new Web Analytics tables/indexes. Keep `analytics_visitor` and existing request-analytics columns intact. Run the migration conflict check against current `main`.
2. Verify authorization on both server and UI; erasure requires owner/admin access plus the literal `DELETE` confirmation. Disabling/erasing must stop ingestion despite stale resolver/config caches and in-flight requests.
3. Verify daily visitor rotation, active sessions across midnight, reversed processing order, concurrent retries, failed database writes and retry recovery. A successful duplicate response must correspond to a committed event, not merely a Redis reservation.
4. Verify returning visitors and session cohorts across hour, date-range and deployment boundaries. Expired records must be excluded even if physical cleanup is delayed.
5. Verify first load, SPA navigation, BFCache, visibility/prerender transitions, duplicate snippets, bot/opt-out filtering, and no browser-storage access. The same event ID is reused across retries.
6. Verify plain/streamed/compressed HTML, CSP headers and meta policies, comments/raw-text/template content, bounded lookahead, non-HTML/download/internal responses, and body-preserving failure behavior.
7. Run format, full build, generated-client checks, unit tests and e2e. Capture before/after light/dark screenshots using only isolated local fixtures. Obtain an independent review and address its actionable findings before merging.

## Deployment sequence

1. Merge the reviewed PR only after required CI passes. No existing project is automatically opted in.
2. Let the normal `images` workflow build the merged revision and trigger `polarlightsllc/infra`'s image update. Confirm the infra update merged; image publication alone is not a completed rollout.
3. Confirm the platform schema migration completed before new API pods become ready. Optional resolver reads must fail closed while the new table is unavailable rather than breaking customer sites. The `ploy-migrator` deployment is for customer database migrations, not the platform schema migration gate.
4. Confirm API, internal, worker and both handler shards are ready on the merged revision, or a verified descendant. Check API health, its reported version and new API schemas. Use the explicit Ploy Kubernetes context, not a shared shell's current context.
5. Separately confirm the `ploy-ui--production` GitHub deployment succeeded for that revision or a descendant. The Kubernetes `ploy-ui` deployment is intentionally scaled to zero; its image tag alone does not prove the customer-facing dashboard updated.
6. Validate the enabled flow against isolated fixtures and, when available, an explicitly self-created production canary only. Do not enable tracking on a customer's site or inspect their events to validate the rollout.
7. Confirm default-off behavior and collection controls, remove temporary test resources/processes, then send the requested rollout notification with the PR URL and verified revision.

## Rollback

- Stop collection using the project setting; keep additive schema and previously collected data. Prefer the collection control to changing unrelated platform deployments.
- If code rollback is needed, use the normal reviewed deployment path. Previous code ignores the additive Web Analytics tables; do not reverse migrations, drop tables, reset databases or rewind unrelated changes on `main`.
- Preserve the existing Traffic pipeline throughout. Do not backfill old daily identities by generating replacement historical salts.
- Keep a concise record of the deployed revision, migration, independent-review result and verification outcomes in the PR. Never attach credentials, customer payloads or customer logs.
