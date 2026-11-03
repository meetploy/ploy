# Private INITIAL HTTP adapters

Status: **local six-case HTTPS composition qualified; hosted execution remains unqualified**. No deployment, production listener, configuration change, hosted qualification or cloud availability is authorized. The committed Host/v1 dependency is `8f894d2c`; the immutable Source dependency is `701ef9b`.

## Fixed connection

Source sends its original signed carrier to HTTPS `POST /execution-backends/initial`. The API gateway relays once to the server-configured sandbox origin at `/v1/sandboxes/_private_execution/initial`. The private router consumes the existing static transport bearer, then normalizes to the single server-owned Host URL `/execution-backends/initial`. It preserves the method, exact body bytes, a content-type-only header allowlist and cancellation propagation. The transport secret is never a Source execution grant.

The private router constructs the actual no-argument Host lazily **after** static-token authentication, once per router. It never reconstructs an existing owner after a failed request. Missing configuration cannot instantiate Host during ordinary server boot. Current enrolled signatures, actual Source state, original ledger/CAS/lease ownership and the Host RAM owner remain authoritative. READ/STOP do not acquire a new live-execution/funding requirement.

The API gateway requires an explicit existing `SANDBOX_URL` origin and `SANDBOX_AUTH_TOKEN`; it has no localhost fallback, caller-selected target or transport override. Redirects and retries are disabled. User cookies, user authorization and arbitrary forwarding headers are not sent to the private service.

## Bounds and failure

- Carrier bytes are capped at128KiB and successful response bytes at64KiB. Non-START config, duplicate/unknown envelope fields and malformed UTF8/JSON fail closed. The relay validates framing only; it never parses the inner private START configuration against caller-derived expectations or reserializes its body.
- Entry clocks and cancellation precede body intake. The original signed absolute expiry and monotonic elapsed budget cover the full relay; headers/body do not renew it. Original3s/30s/120s request windows and250ms authority windows are unchanged.
- An aborted/expired relay never retries. A response arriving after closure has its newly acquired body cancelled. A late response does not extend a request or create another dispatch.
- Only a bounded schema-shaped signed Root200 response is relayed unchanged. Error responses expose fixed metadata rather than upstream/private error text. Responses are no-store; cookies and redirect locations are not forwarded.
- Parse/transport exceptions are consumed locally. No adapter logs carrier strings, runner tokens or authorization headers. Local tests capture logger output and inspect middleware; no-op tracing is **not** evidence about span exporters. Hosted telemetry/retention remains unqualified.

## Verification scopes

`apps/api/src/services/execution-initial.spec.ts` covers25 framing/fault cases plus two late-response cancellation regressions. `apps/sandbox/src/execution-initial-lifecycle-routes.spec.ts` covers11 transport-auth, URL normalization, abort and singleton cases using a mock Host; these tests do not prove actual ownership. The independent late-response oracle is retained unchanged.

The opt-in `apps/sandbox/src/execution-initial-http.pg.spec.ts` uses real local HTTPS listeners, original Source host/SNI, per-Agent fixture CA validation, physical loopback pinning, the actual Source deployment HTTP handler, actual private Host/store/native PostgreSQL and synthetic provider SDK responses. It does not call `Host.handle` directly as a transport substitute. The Source checkout must have exact commit701ef9b and clean status; use an isolated detached checkout rather than changing another tab’s files. All actual database/cache targets are pinned and verified before client imports.

```sh
PLOY_INITIAL_HTTP_PG=1 PLOY_INITIAL_HTTP_SOURCE_ROOT=/path/to/clean-source-701ef9b pnpm exec vitest run --no-file-parallelism apps/sandbox/src/execution-initial-http.pg.spec.ts
```

The native test target is the separately verified Root-owned loopback PostgreSQL17.11 fixture on32849, with its exact role/database/data directory and normal WAL/fsync settings; Redis remains the owned32846 fixture. This command is not permission to create/reconfigure services or use default/shared databases.

Root independently completed **all six uninstrumented HTTPS cases:6 passed,0 failed,0 skipped in11.07s**, against exact committed HTTP snapshot `9d14cc61` and clean Source `701ef9b`, with verified native PostgreSQL/cache targets and diagnostics disabled. This covers real TLS/private HTTP and signature proofs, independent lost-before-delivery READ/direct STOP, lost START acknowledgement, denied-execution cleanup and transport authentication. No deadlines, signatures, effect order, clocks or retry policy changed. This is local code-connection qualification, not hosted execution approval.

Earlier runs remain **mixed historical evidence**, not erased or combined into a full pass. ROOTCAUSE-ONLY diagnostics found a Source initial-state response exceeding250ms while shared10-CPU host load exceeded100; load before the successful serialized run was11/17/34. A longer setup hook covers module loading/TLS fixture creation only. Instrumented runs are never qualification.

Original Docker/WAL failures and all mixed runs remain evidence. Local TLS/CAS/lock tests are not hosted TLS, image isolation, physical erasure or production-availability proof. Owned fixtures remain retained until their owners release them.
