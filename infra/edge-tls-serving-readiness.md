# Gateway serving readiness

New edge-domain verification requires an explicit `PLOY_EDGE_TLS_SERVING_PROFILE` matching `edge-tls-serving-profile.schema.json`. There is no default Gateway target, family set or proof policy. Preserve established verified domains during rollout.

A serving proof binds the current certificate generation and leaf, hostname/SNI, owner/binding, map and publication to repeated complete, fresh TLS 1.2 and TLS 1.3 observations. Platform-wildcard readiness also requires the active PRIMARY entry to reference the expected wildcard certificate. A concrete wildcard SNI is operator-owned configuration, must be covered by that wildcard and must use the same Gateway publication. Probes perform TLS handshakes, not application HTTP requests.

## Family safety interlocks

Recursive AAAA TTL is a residual cache lifetime, not a bound on all other client caches. Observed or planned IPv6 therefore creates a permanent obligation; removing AAAA does not clear it. Unsupported HTTPS/SVCB or an incomplete observation also cannot prove the absence of IPv6.

Before public DNS I/O, the current fenced observer commits a PostgreSQL safety interlock in the existing `lock` table:

- `worker:edge-tls-serving:<resource>:ipv6-required:uncertain` identifies the observer token that began an observation.
- Only that same still-current fenced observer may delete its uncertainty, and only after a complete validated publication snapshot.
- A complete snapshot requiring IPv6 creates `worker:edge-tls-serving:<resource>:ipv6-required`, a permanent known-family interlock.
- A subsequent owner cannot clear an earlier observer's uncertainty. This preserves the restriction across crashes, expired leases, late DNS responses, Redis failures and Redis history eviction.
- These are permanent safety interlocks, not timed leases: never pass these keys to generic lock acquisition, renewal, force-release or garbage collection. The ordinary serving claim has the distinct `:lock` suffix. There are at most two family-interlock rows per certificate hostname.

Redis mirrors the family restriction but is not the authority for its existence. These interlocks have no automatic expiry or supported automatic reset. A partial observation may leave a hostname permanently requiring IPv6 even if later snapshots are A-only. Recovery needs a separately reviewed, explicitly authorized publication/cache-horizon proof; deleting rows or resetting a canary is not a recovery procedure.

An IPv4-only stage can verify a genuinely fresh hostname when effective and planned publication are completely validated A-only and no known/uncertain IPv6 interlock or retained Redis history exists. Any IPv6 obligation remains fail-closed if IPv6 cannot be probed.

## Release gates

Use normal source review, CI, merge and image publication. Coordinate an independently reviewed image/profile infrastructure change; do not apply an older image update after a newer release. Drain old workers before interpreting a new proof. Retain existing canaries and evidence, then require a genuinely fresh second canary after rollout. Do not change DNS or reset certificate state to make a proof pass.
