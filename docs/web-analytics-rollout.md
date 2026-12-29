# Optional Web Analytics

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

## Rollback

- Stop collection using the project setting; keep additive schema and previously collected data. Prefer the collection control to changing unrelated platform deployments.
- If code rollback is needed, use the normal reviewed deployment path. Previous code ignores the additive Web Analytics tables; do not reverse migrations, drop tables, reset databases or rewind unrelated changes on `main`.
- Preserve the existing Traffic pipeline throughout. Do not backfill old daily identities by generating replacement historical salts.
