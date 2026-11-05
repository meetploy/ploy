# @meetploy/analytics

Vendor-neutral, dependency-free TypeScript event SDK and deterministic product-query engine. Event names and property meanings are application-defined; no domain-specific event taxonomy is built in.

```sh
npm install @meetploy/analytics
```

ESM only. Entry points: `@meetploy/analytics` (SDK and query engine), `/client`, `/correlation` (keyless Web/request helpers), `/server`, `/engine`, `/ploy-auth` and `/wire`.

## Browser

```typescript
import { createAnalyticsClient } from "@meetploy/analytics/client";

const analytics = createAnalyticsClient({
  endpoint: "https://analytics.example/v1/product-analytics/ingest",
  publicKey: "pa_pub_example",
});

// Call only after your consent UI has obtained analytics consent.
analytics.setConsent(true);
analytics.track("artifact.saved", { kind: "note" });
await analytics.flush();

// Rotate the anonymous identity and discard queued events on account changes.
analytics.reset();
// Revoke consent, discard queued events, cancel delivery and forget identity.
analytics.setConsent(false);
await analytics.teardown();
```

Collection starts off. Calling `identify()` from your successful sign-up, sign-in or session-restoration handler enables collection and cross-view journeys by default; anonymous collection still needs `setConsent(true)`. Set `requireExplicitConsent: true` to require a separate consent grant before identification, or `correlate: false` to disable linking. An explicit `setConsent(false)` is never overridden by a later identification; grant again explicitly to resume. Permission and opt-out state are memory-only: reapply any saved application preference before identification on each new page load. The application is responsible for appropriate notice and a lawful basis: signing in is not itself universal legal consent.

No cookies, storage, URL, IP address, user agent, user identity, or group membership are read automatically. Anonymous identity is random and memory-only: a new SDK instance starts a new identity. `reset()` preserves collection permission but rotates identity and ends default signed-in linking. Repeated consent grants are idempotent. Revocation cannot retract a request already received by the server.

Use `normalizeBrowserContext(href, referrer?)` from the root export only when explicitly choosing to send navigation context. It strips current URL query/fragment, reduces referrer to its HTTP(S) origin, and retains only bounded campaign labels (`utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`). Review pathname and campaign labels for personal data before calling: this helper is not a universal PII classifier. Prefer route templates such as `/documents/:id` rather than user-specific paths. SDK context accepts paths without query/fragment; all unexpected context keys are discarded.

## Identify signed-in users and connect journeys

In **Analytics → Product analytics → Settings**, owners/admins must separately enable **identified users** and **cross-view correlation**. Both project settings still default off; identifying a user never overrides them. In projects that enable these features, identification activates the browser's journey without another opt-in prompt, unless the app requires explicit consent or the user has opted out. Identity traits are an explicit exception to generic event-property redaction: only a distinct user ID, email and organization ID are accepted. They are encrypted at rest; exact-match searches use project-keyed hashes.

```typescript
const analytics = createAnalyticsClient({
  endpoint: "https://analytics.example/v1/product-analytics/ingest",
  publicKey: "pa_pub_example",
  // requireExplicitConsent: true, // For apps that need a separate consent step.
  // correlate: false, // To disable the default signed-in journey bridge.
});

// After successful signup/sign-in or restoring the authenticated session:
// identify() activates collection and the memory-only journey automatically.
// Use your application's stable user ID, not an organization ID.
analytics.identify("user_123", {
  email: "person@example.com",
  organizationId: "customer_org_456",
});
analytics.track("signup.completed");

// Only these explicitly instrumented, same-origin fetches carry shared context.
await analytics.fetch("/api/checkout", { method: "POST" });
await analytics.flush();

// On logout or account switch, rotate context and discard pending old-user data.
analytics.reset();
```

`identify(distinctId, traits?)` queues a reserved `$identify` event, then includes a snapshot of the identity on subsequent events. It can be called repeatedly to update email or organization. The organization ID is a filter/group attribute, never a person identifier: two people in one organization remain distinct. Omitting a trait preserves its stored value. Calling `identify` for a different user automatically resets context and discards old queued events. Explicit `reset()` on logout is still required. Invalid traits throw before activating collection or queueing. With `requireExplicitConsent: true`, identification before `setConsent(true)` returns false. Call identification only from your authenticated application lifecycle, not from failed login attempts or unverified signup forms. The reserved identify event does not need a registered custom event schema.

The same consenting anonymous context connects signup activity captured before `identify()` to that user. A new SDK instance has a new anonymous context; a later explicit identify() can connect consenting contexts to a browser-asserted profile. Once a profile is server-asserted, browser claims cannot mutate it, attach contexts or extend its expiry: authenticate the user and call server.identify(browserAnonymousId, userId, traits) for each consented context. Server promotion detaches other untrusted browser aliases; their pseudonymous events are retained until expiry and are not reached by that person's later erasure. Nothing reads cookies, local storage, session storage or device fingerprints. Anonymous Web visitor estimates are not used as permanent user IDs.

With correlation enabled in both the project settings and SDK, the tracker links the **current pageview** to the shared context when the SDK opts in, and includes context on subsequent pageviews. The explicit opt-in can associate the currently open pageview even if that one pageview was recorded before the SDK consent action. It does not backfill arbitrary earlier visits or match IP addresses. If your policy requires Web collection and association to start only after consent, disable automatic Web injection and load the manual tracker after consent. `analytics.fetch()` adds the ordinary, untrusted `Ploy-Analytics-Context` header only to same-origin calls and rejects redirects to prevent direct cross-origin leakage. Your worker can see the opaque header: do not forward it to third-party services. It conveys an analytics label, never trusted platform identity. Ordinary `fetch`, navigations, initial document loads, assets and cross-origin calls are not automatically instrumented. Use the wrapper for application API calls, not navigation or OAuth redirects. Global Privacy Control and Do Not Track suppress correlation.

In **Product analytics → People**, search by exact user ID, normalized email or organization ID; an additional organization filter can narrow the result. Open a person's activity to inspect retained product events, linked Web pageviews, and instrumented request metadata. Web analytics also offers a recent-pageview journey inspector. Counts remain separate; correlation does not turn a request into a pageview.

Browser identity is **browser asserted**, not verified authentication: publish-only keys are public and events can be spoofed. Use authenticated application code with a server analytics key for **server asserted** labels, or the separate Ploy Auth adapter for verified actors. Neither labels nor correlation IDs can authorize access to application data. Never trust a browser-supplied email, organization ID or context as proof of the signed-in user.

Server events accept `identity: { distinctId, email?, organizationId? }` in their event options. `server.identify(anonymousId, distinctId, traits?)` sends a profile update without a custom event. Pass the same consented browser context when relating a server-side purchase to a visit; obtain user identity from your authenticated session. A later payment webhook must retain that reference explicitly—it cannot recover the original visitor from an email or IP. Profile and alias data follows the configured product retention; operational request logs retain their separate policy. Consent revocation stops future delivery and clears memory, but does not erase data already received.

## Keyless Web/request correlation

Apps that publish product events only from their server can use the supported `@meetploy/analytics/correlation` subpath without a browser publish key, event transport, timers or a dummy client:

```typescript
import {
  publishAnalyticsContext,
  clearAnalyticsContext,
  correlatedFetch,
} from "@meetploy/analytics/correlation";

let contextId: string | undefined;

function setJourneyConsent(granted: boolean) {
  if (granted && contextId) return;
  if (contextId) clearAnalyticsContext(contextId);
  contextId = granted ? crypto.randomUUID() : undefined;
  if (contextId) publishAnalyticsContext(contextId);
}

// Only after explicit consent for account-linked browsing.
setJourneyConsent(true);
await correlatedFetch(contextId, "/api/checkout", { method: "POST" });

// Withdraw consent, or clear before switching accounts/workspaces.
setJourneyConsent(false);
```

These are low-level helpers: the app owns the consent decision and the opaque, memory-only UUID. Do not publish or pass a context before the relevant consent. Clear and rotate it on logout/account changes; a later grant must use a new UUID. Global Privacy Control and Do Not Track independently suppress publishing/tagging. No helper reads or writes cookies or browser storage, allocates an identity, or sends product events. A context request from a tracker that loads later receives the currently published UUID; clearing it removes that listener.

`correlatedFetch(undefined, ...)` makes an ordinary application request with both current and legacy context headers stripped. A valid consented context is attached only to same-origin requests; redirects are rejected while attaching it. Other application request options, including normal credentials, are preserved. The opaque header is visible to your worker and must not be forwarded to third parties. It is not authentication.

Enable cross-view correlation in the project, then authorize each signed-in browser context from your authenticated server via `server.identify(contextId, realUserId, traits)`. Never trust a caller-provided user ID, email, organization or context as proof of identity. Server-asserted profiles require this server authorization; publishing an opaque context alone does not identify a person. Browser helpers need no publish key or allowed-origin entry when all event ingestion remains server-side.

## Server

```typescript
import { createAnalyticsServer } from "@meetploy/analytics/server";

const analytics = createAnalyticsServer({
  endpoint: "https://analytics.example/v1/product-analytics/ingest",
  secretKey: "pa_srv_example",
});
analytics.setConsent(true);
analytics.track("artifact.generated", {
  anonymousId: "application-generated-opaque-id",
  properties: { kind: "note" },
});
await analytics.teardown({ flush: true });
```

Never send a server key to a browser. Browser and server key types are distinct and checked on construction. Server consent is the application's responsibility: do not enable a shared producer for people who have not consented. Explicit application identity labels require the identified-user feature described above. Unexpected identity fields are rejected or omitted; labels do not become verified authentication. Verified actors require a separate trusted authentication flow, not an SDK property.

## Optional verified Ploy Auth adapter

The generic client stays cookie-free and is anonymous unless you explicitly identify a user. Import the separate `@meetploy/analytics/ploy-auth` adapter only for applications using Ploy Auth:

```typescript
import { createPloyAuthAnalyticsClient } from "@meetploy/analytics/ploy-auth";

const analytics = createPloyAuthAnalyticsClient({
  authOrigin: "https://app.example",
  endpoint: "https://analytics.example/v1/product-analytics/ingest",
  publicKey: "pa_pub_example",
});
// After successful signup/sign-in or restoring the authenticated session:
// starts collection and linking only after Auth verifies the live session.
await analytics.identifyPloyAuth();
analytics.track("artifact.saved");
await analytics.flush();

// Purge queued identity data, revoke session identity consent, rotate the ID,
// and resume anonymous collection if collection consent is still enabled.
await analytics.resetPloyAuth();
// Disable all collection and revoke identity consent instead:
await analytics.setConsent(false);
await analytics.teardown();
```

The adapter never accepts client claims as verified actors. The trusted first-party Auth service derives verified identity from the live email-verified session. Its optional generic identify() method records separate browser-asserted labels only when identified users are enabled; it cannot override the verified Auth actor. Calling `identifyPloyAuth()` first drops unsent anonymous events and rotates the anonymous ID: it never aliases earlier anonymous history to a verified account. Generic `identify()` also uses the automatic app-asserted journey policy while the adapter is in anonymous mode. It returns false in pending, failed or verified Auth mode: app-asserted labels must not rotate a context already bound to a verified consent token. Call `resetPloyAuth()` before switching back to generic identification.

Tracking and cross-view linking are blocked while verification is pending or failed. `identifyPloyAuth()` enables collection automatically unless `requireExplicitConsent: true` or an explicit opt-out prevents it; linking starts only after verification succeeds and still honors `correlate: false`, Global Privacy Control and Do Not Track. Call `resetPloyAuth()` on sign-out/account changes; a verified request rejected by Auth blocks further tracking instead of silently downgrading or renewing consent.

Only this optional adapter uses credentialed analytics-delivery requests to the configured `authOrigin`. It calls `POST /_ploy/auth/analytics/consent` once per identification call with `{consent:true,anonymousId}`, retaining the returned opaque `consentToken` in memory only (at most 15 minutes, capped by the session). Each batch and delivery retry calls `/grant` with `{consentToken}` for a fresh single-use 60-second grant, then `/events` with `{grant,batch}`. Retried event IDs remain stable; grants are never reused. Consent is never automatically renewed. Auth token responses are bounded to 4 KiB and all requests have deadlines. `/revoke` receives only `{consent:false}` and invalidates the live session's consent across all tabs and anonymous IDs; an old consent token cannot regrant after revocation.

Reset/revoke discard local queues and credentials immediately, even if the network revoke fails. Await these methods and handle errors if server acknowledgement is required. Requests already committed cannot be retracted. Identity reset/revocation does **not** delete previously stored analytics; use the separately authorized data-deletion flow. Teardown clears local tokens but is not a server revocation action; revoke explicitly before teardown when desired. `getAnonymousId()` on the generic client exposes only its current memory-only random ID, never a verified identity.

## Wire contract v1

`POST` to the explicit endpoint, `Authorization: Bearer <key>`, JSON:

```json
{
  "version": 1,
  "consent": true,
  "events": [
    {
      "id": "00000000-0000-4000-8000-000000000001",
      "name": "artifact.saved",
      "version": 1,
      "timestamp": "2026-01-01T00:00:00.000Z",
      "anonymousId": "opaque-random-id",
      "properties": { "kind": "note" }
    }
  ]
}
```

The event schema version (1–1000) is independent of the envelope version. Custom event names match `[a-zA-Z][a-zA-Z0-9_.-]{0,63}`; `$identify` is reserved for explicit profile updates. Properties are at most 20 own scalar fields (string, finite number, boolean, null), keys matching `[a-zA-Z][a-zA-Z0-9_]{0,47}`, strings at most 256 characters. Event catalog configuration and stricter backend validation/redaction still apply. The ingest service accepts timestamps at most 24 hours old or 5 minutes in the future; the SDK uses capture time and does not offer backdating.

Batches contain at most 20 events and 16 KiB of UTF-8 JSON. Queue capacity defaults to 1,000 events (including in-flight events); `track()` returns false when disabled or full and throws for invalid data. Retryable failures are network failures, timeouts, HTTP 429 and HTTP 5xx. Other HTTP errors are terminal. Event IDs, timestamps and serialized bodies remain unchanged across retries. The backend deduplicates event IDs within a project and returns HTTP 202 after committing ingestion.

Delivery defaults: 3 attempts, 5-second request timeout, 250 ms exponential backoff capped at 10 seconds, 10-second periodic flush, 15-second whole-flush deadline. Every setting has a finite maximum. A flush processes only the queue present when it started; events added during it remain pending. Expired/failed batches are dropped after the bounded attempt budget; unsent batches remain queued after a flush deadline. `FlushResult` reports sent, dropped and pending counts. Teardown discards anything left and returns pending zero. These are in-memory, best-effort producers, not durable queues or exactly-once delivery systems. Automatic process-exit/page lifecycle handlers are intentionally absent: call flush or teardown explicitly. Analytics delivery requests omit cookies and referrer and reject redirects. The optional analytics.fetch() application-request wrapper preserves ordinary fetch credential/referrer options; it does not read or create tracking cookies, and it forces redirect rejection only when attaching context. `fetch`, clock and UUID factory are injectable for deterministic tests.

## Exact historical queries

Import `computeFunnel`, `computeRetention`, `computeCohort` and `computeBreakdown` from `@meetploy/analytics/engine`. Never import package source across workspaces; package exports resolve built declarations and JavaScript.

Every query requires trusted `organizationId`, `projectId` and a half-open `[from, to)` cohort window. Stored events require those same scope identifiers plus trusted pseudonymous `actorId`, event ID, name, event timestamp and optional scalar properties. The engine independently discards other tenants/projects. Scope values still must come from server authorization; the pure engine is not an authorization service. Identical event IDs within a scope are deduplicated; conflicting duplicates fail.

Supply `EventHistory` with `events`, coverage `from`/`to`, `complete: true` and no sampling. Coverage is an assertion made by the storage adapter: it must read the full bounded historical set, not a latest-N/realtime list, and must fail if a limit truncates that set. Incomplete/sampled input and histories larger than 100,000 events are rejected, never silently approximated. Exactness means distinct actors within this asserted retained history, not all-time people or verified humans. Retention expiry, late arrival, deleted data, multiple browser instances and missing instrumentation affect results. The engine does not infer completeness, stitch users, consult an external clock, or resolve identity.

- **Funnels:** `steps: EventSelector[]`, `conversionWindowMs`. Each actor who matches the first step inside the cohort window counts once in the denominator. Any ordered matching path can convert, including paths beginning at repeated first steps. Each next step must have a strictly greater event timestamp; tied timestamps never establish order. The conversion deadline is inclusive and measured from the chosen first step. Conversions may happen after the cohort end; complete history must cover `query.to + conversionWindowMs`. Every step rate is relative to the first-step denominator, zero for an empty denominator.
- **Retention:** `entry`, `returning`, `interval: day | week | month`, `periods`. Cohort entry is the first matching event **within the selected window**, not necessarily the actor's lifetime first event. Calendar periods use UTC midnight, Monday-start weeks and calendar months, never rolling 24-hour intervals. Period zero is the entry calendar bucket. Return events before an actor's entry are excluded. An actor counts once per bucket; returns exactly at its exclusive end belong to the next bucket. Buckets not fully covered by history's exclusive end return `actors: null, rate: null`, not zero. Rates use the full cohort size.
- **Cohorts:** reusable declarative `event` conditions with `minCount`/`maxCount`, nested `and`/`or` (up to 64 nodes, depth 8). Definitions may be saved by the application and recomputed. Without an explicit universe, zero-occurrence rules apply only to actors with some observed event in the selected window. Optional `QueryScope.actorIds` supplies a trusted, already tenant/project-scoped actor universe, including actors with zero events; the caller must authorize this universe. Use returned `actorIds` on another query to reuse a materialized cohort; an empty list selects nobody. Query and cohort windows remain explicit.
- **Properties/grouping:** exact scalar `eq`, `neq`, `in`, `exists`, and numeric `gt/gte/lt/lte` filters. Missing differs from explicit null; `neq` does not match missing. Property names are literal keys, not dotted paths. Breakdown allows up to three property dimensions and 10,000 result groups. Missing and null share a null grouping bucket. Optional `sumProperty` sums finite numeric values without imposing event/currency semantics; use integer minor units for financial amounts and group by currency yourself. Unsafe integer inputs/sums and non-finite sums are rejected; fractional values still use JavaScript floating-point arithmetic.

All ordering is timestamp/code-unit based and deterministic for the same input. Bounds deliberately reject oversized queries: narrow the historical window rather than feeding sampled data into an exact result.
