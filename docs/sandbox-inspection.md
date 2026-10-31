# Non-waking sandbox inspection

The injected namespace and client expose frozen `capabilities.readOnlyInspection === true` without contacting the provider. `client.inspect({ processId?, markerPath? })` forwards only these two fields to the private `POST /v1/sandboxes/:externalId/inspect` route. `markerPath` must be absolute. Scope comes from the binding and signed token, is re-authorized on the server, and cannot be replaced by options or launch/profile fields. Normal signed customer tokens are supported; this is not an admin-only endpoint.

The shared/public `SandboxInspection` result is:

```ts
{
  state: "running" |
    "stopped" |
    "transitioning" |
    "missing" |
    "destroyed" |
    "unknown";
  knownStopped: boolean;
  reservation: "none" | "pending" | "allocated" | "destroyed";
  process: SandboxProcessInfo | null;
  markerPresent: boolean | null;
}
```

- Missing DB record: `missing / none`, no provider calls. Destroyed tombstone: `destroyed / destroyed`, no provider calls even if an old handle remains. Both retain `markerPresent: null`: ledger state does not prove absence in an orphaned or asynchronously deleting guest filesystem.
- Missing handle **or unresolved creation attempt**: `unknown / pending`, no provider calls. Pending creation metadata wins over an old live handle; inspection cannot adopt that generation.
- A provider 404 for a known handle is `missing / allocated`, not a fresh reservation. Only `missing / none` can be considered for a consumer's separately claimed, pending epoch-1 first launch. Inspection never grants or performs that launch itself.
- `knownStopped` is true only for an authoritative fully-stopped observation: Boat `archived`, or complete Docker state proving `exited` with all running/paused/restarting/dead flags false. Coarse `exited`, provider errors and transitions never establish this proof.
- Process and fixed marker probes run only after observing an already-running instance. A failed requested process probe returns `unknown` immediately and never proceeds to a marker probe. Marker probes use an absolute isolated Python interpreter and `lstat`; only ENOENT/ENOTDIR establish absence. EACCES, unsupported interpreters, stderr, failed/truncated output or unrecognized results remain `null`. No shell `test -e` false-negative is treated as proof.

The core takes the lifecycle lock for a consistent reservation snapshot but never calls `ensureRunning`, launch, create, resume, secret preparation, provider writes, or `store.touch`. Idle/TTL timestamps are unchanged. Existing `getProcess`/list behavior remains compatible and can still wake a sandbox; callers requiring observation must use `inspect`.

This capability is an API contract, not an isolation/availability attestation. Rollout feature flags remain disabled until the consumer's actual provider/operator proof passes. No schema, consent or policy changes are included.
