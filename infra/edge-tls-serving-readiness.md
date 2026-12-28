# Gateway serving readiness

New edge-domain verification requires an explicit `PLOY_EDGE_TLS_SERVING_PROFILE` matching `edge-tls-serving-profile.schema.json`. There is no default Gateway target, family set or proof policy. Preserve established verified domains during rollout.

A serving proof binds the current certificate generation and leaf, hostname/SNI, owner/binding, map and publication to repeated complete, fresh TLS 1.2 and TLS 1.3 observations. Platform-wildcard readiness also requires the active PRIMARY entry to reference the expected wildcard certificate. A concrete wildcard SNI is operator-owned configuration, must be covered by that wildcard and must use the same Gateway publication. Probes perform TLS handshakes, not application HTTP requests.

## Family safety interlocks

Recursive AAAA TTL is a residual cache lifetime, not a bound on all other client caches. Observed or planned IPv6 therefore creates a permanent obligation; removing AAAA does not clear it. Unsupported HTTPS/SVCB or an incomplete observation also cannot prove the absence of IPv6.

Before public DNS I/O, the current fenced observer commits a PostgreSQL safety interlock in the existing `lock` table:

- `worker:edge-tls-serving:<resource>:ipv6-required:uncertain` identifies the observer token that began an observation.
- Only that same still-current fenced observer may retire its uncertainty after all observation operations have settled and closed. A failed-but-closed attempt with no IPv6 facts can retire its own bookkeeping, but remains an unsuccessful publication/proof round.
- Any positive planned/observed IPv6 fact creates `worker:edge-tls-serving:<resource>:ipv6-required` before owned uncertainty is retired, even when a later operation fails. This separate known-family interlock is permanent.
- A subsequent owner cannot clear an earlier observer's uncertainty. This preserves the restriction across crashes, expired leases, late DNS responses, Redis failures and Redis history eviction.
- These are permanent safety interlocks, not timed leases: never pass these keys to generic lock acquisition, renewal, force-release or garbage collection. The ordinary serving claim has the distinct `:lock` suffix. There are at most two family-interlock rows per certificate hostname.

Redis mirrors retained restrictions but is not their authority. Ordinary native DNS timeouts, upstream HTTP failures and plan-read failures are retryable when the complete underlying operation has settled/closed, no IPv6 fact was received, and the same fenced owner can finish its bookkeeping. Rejected adapters without an explicit closure receipt, unresolved/late I/O, lost leases, pod crashes, failed bookkeeping transactions and indeterminate partial/malformed/oversized payloads retain uncertainty. Native body timeouts are retryable only when no bytes were received and closure is proven; a body-read failure after any payload bytes remains uncertain. Positive IPv6 facts remain permanent even after a failed-but-closed attempt.

Retained known/uncertain interlocks have no automatic expiry or supported automatic reset. Later healthy A-only publication does not erase another observer's uncertainty or known IPv6. Clearing those restrictions needs a separately reviewed, explicitly authorized publication/cache-horizon proof; deleting rows or resetting a canary is not a recovery procedure. Closing a no-facts failure is not such a reset: it does not clear prior restrictions, does not create passing evidence and still requires a new complete healthy publication plus the entire strict TLS stability sequence.

An IPv4-only stage can verify a genuinely fresh hostname when effective and planned publication are completely validated A-only and no known/uncertain IPv6 interlock or retained Redis history exists. Any IPv6 obligation remains fail-closed if IPv6 cannot be probed.

## Release gates

Use normal source review, CI, merge and image publication. Coordinate an independently reviewed image/profile infrastructure change; do not apply an older image update after a newer release. Drain old workers before interpreting a new proof. Retain existing canaries and evidence, then require a genuinely fresh second canary after rollout. Do not change DNS or reset certificate state to make a proof pass.
