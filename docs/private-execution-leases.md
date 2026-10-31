# Private protected-file profiles and absolute execution leases

This is a generic platform resource, not provider subscription approval, JWT verification, or a Docker-in-production feature. Production uses Boat on the existing sandbox service; no Docker daemon is required. The current protected backend is **root-owned-file**, never a read-only mount. Docker read-only mounts are tested separately, not advertised as Boat protection.

## Trust and availability

A trusted Phantom owner worker validates the selected provider's official identity/JWKS, issuer, audience, account, expiry and access-only codec. It sends only selected `auth.json` bytes privately to Ploy. Generic Ploy does not assert vendor approval or inspect JWTs. Phantom must separately enforce one task per canonical connection, account matching, native CLI compatibility and no prompt replay. A stolen access token remains usable until its actual provider expiry; stopping a lease does not cryptographically revoke that token.

Ploy encrypts profile payloads with AES-256-GCM and a domain-separated key derived from the platform `ENCRYPTION_KEY` keyring. There is no development fallback key for profiles. Authentication binds profile ID, organization/project, application owner issuer/subject/tenant, opaque connection, family/provider, provider issuer/account fingerprint, connection version, profile generation and expiry. No profile bytes enter Phantom KV, public metadata, logs, recipes, snapshots/templates or process arguments. Profile installation uses the provider's private file channel before any actor starts; staging contents are removed by the root installer. Never put profile content in a shell command or `--command`.

`GET /v1/projects/{projectId}/private-profile-capabilities?organizationId=...` returns flat `{available,reason,protectionKind:"root-owned-file",sourceHash}`. Availability requires completed hosted observations pinned to the actual deployed enforcement-source digest and selected native template snapshot. There is no public evidence-write endpoint, `verified` override or global default enablement. Source or template changes invalidate prior evidence. Local Docker/PG tests do not enable hosted capability.

## Wire contract

All responses are **flat JSON**, not `{data}` or `{profile}`. Public routes require an authenticated platform CLI/web session, exact project organization and owner/admin role. Private service routes additionally require the platform-only sandbox control credential; scoped sandbox/agent tokens cannot call them. Responses use `Cache-Control: no-store`.

### Provision / metadata

`POST /v1/projects/{projectId}/private-profiles`:

```json
{
  "organizationId": "org",
  "ownerId": "application-owner-hash",
  "ownerIssuer": "https://identity.example",
  "ownerSubject": "subject",
  "tenantId": "tenant",
  "connectionId": "opaque-canonical-connection",
  "family": "codex",
  "provider": "openai",
  "providerIssuer": "https://provider.example",
  "providerAccountHash": "64-lowercase-hex",
  "version": 1,
  "expiresAt": 2000003600000,
  "files": [{ "name": "auth.json", "contentBase64": "private-stdin-only" }]
}
```

Times are absolute epoch milliseconds. Profile lifetime is at most one hour, with more than the 60-second lease buffer remaining. Generic filenames must be safe single components, not paths; 1–16 unique files, at most 64 KiB decoded in total. Phantom's current codecs permit **exactly one `auth.json`**, no refresh credentials, HOME, history or configuration upload. `family` and `provider` remain separate (for example `opencode` / `openai`). Application `ownerId` is Phantom's canonical owner key, not an email or unverified request claim.

The metadata response contains `profileId`, all binding fields above except file contents, server `generation`, `createdAt`, `revokedAt:null|ms`, and `files:[{name,readonly:true}]`. `GET /v1/projects/{projectId}/private-profiles/{profileId}?organizationId=...` returns the same metadata without starting/resuming a VM. Encrypted payloads are never returned.

### Reserve / initialize / execute

`POST /v1/projects/{projectId}/private-profiles/{profileId}/leases`:

```json
{
  "organizationId": "org",
  "leaseId": "caller-reserved-uuid",
  "taskId": "task",
  "attemptId": "attempt",
  "epoch": 1,
  "leaseEpoch": 1,
  "sandboxId": "new-external-sandbox-id",
  "expiresAt": 2000000900000
}
```

Caller lease IDs are idempotent only for exactly the same requested scope/deadline. Scope reuse is rejected. The connection lock plus a database unique active-slot index enforce one active task across all profiles/families of the canonical owner/connection. Stopped sandboxes are not reassigned to another lease. The reservation atomically persists the lease **and an immutable sandbox-level reference**, before any provider launch.

The flat lease response contains `leaseId,profileId,projectId,organizationId,ownerId,connectionId,family,provider,version,generation,taskId,attemptId,epoch,leaseEpoch,sandboxId,scopeHash,hardNotAfter,status`. `hardNotAfter` is the minimum of the requested absolute expiry, profile expiry minus 60 seconds and the funded native policy window. Connection `version` and profile reinstall `generation` are separate.

`scopeHash = SHA256(JSON.stringify([leaseId,ownerId,connectionId,version,family,provider,leaseEpoch,taskId,attemptId,epoch]))`.

`POST /v1/projects/{projectId}/execution-leases/{leaseId}/launch` with `{organizationId,confirmation:projectId,sandboxConfirmation:sandboxId}` initializes the protected component; it does **not** submit a native prompt. The provider handle/policy receipt is committed before fallible profile installation. Failed/uncertain initialization retains provisioning state and is never automatically replayed. Stop/reconcile the same lease instead.

A successful initialization adds `protectionKind:"root-owned-file"`, `sourceHash` and `protection` observations: `sourceKind`, UID/GID 10001, cleared groups, NoNewPrivs, empty effective capabilities, separated writable state, allowed read, denied write/unlink/rename/chmod, file UID 0/GID 10001/mode **"0440"**/link count 1/no symlink, parent UID 0/GID 10001/mode **"0550"**, and protected ancestors. Modes on the wire are four-digit octal **strings**.

Installation is fixed at `/run/ploy/private-profiles/{profileId}/`. All ancestors are root-owned and non-agent-writable. One VM is permanently bound to one lease, including idle and partial installs. Native processes use UID/GID 10001, cleared groups, NoNewPrivs and no capabilities. HOME, XDG directories and the writable workspace are separately created on the VM's persistent filesystem at `/var/lib/ploy/agent-state/{leaseId}/`; the default actor cwd is its `workspace/`. The platform's private root helper and admission locks are not actor-writable. Before any actor starts, `/tmp/ploy-proc` is sealed 0700 to the separately observed provider-controller UID/GID (never 10001); unsafe pre-existing ownership/permissions or symlinks are rejected. The actual kernel proof also denies actor writes to privileged bookkeeping, preventing preplant/rewrite of scripts later executed by the trusted controller. Root bootstrap uses a fixed noninteractive privileged provider command; inability to confirm it fails closed before profile staging.

All user exec/stream/stable-process commands pass through the protected actor wrapper. User env/cwd apply **inside** that identity, not to privileged bookkeeping. For leased sandboxes, legacy root file/Git/environment APIs and random-ID background starts are explicitly unavailable; use actor commands and a stable process ID. Process status/log inspection does not auto-resume a protected VM. Stop/destroy remain possible after expiry/revocation.

The manager checks the authoritative lease before every launch/reuse/exec; missing API rows are not permission to resume. Provider create **and every resume retry** recompute TTL from the remaining absolute deadline. The protected root watchdog is independent of the untrusted actor and starts cleanup **10 seconds before** `hardNotAfter`; actor admission uses that earlier deadline. A separate provider TTL is the outer bound. Scheduling/transport latency is not an exact-dollar or zero-jitter guarantee. A resumed VM must re-prove protection and re-arm the same absolute root deadline; it cannot silently restart native prompts. If `/run` was lost on that same provider instance, only an already-ready, still-authorized lease may rehydrate its bound encrypted profile before actor execution. Corrupt/partial protected state fails closed. A missing or non-resumable prior provider handle never silently creates a replacement VM for a leased task.

### Status / stop / disconnect

`GET /v1/projects/{projectId}/execution-leases/{leaseId}?organizationId=...` returns metadata only, without a launch/resume. A terminal lease retains its full `stopReceipt`.

`POST /v1/projects/{projectId}/execution-leases/{leaseId}/stop` with the same confirmations fences that lease, confirms process/storage destruction and returns:

```json
{
  "leaseId": "lease",
  "sandboxId": "sandbox",
  "scopeHash": "64-lowercase-hex",
  "stopped": true,
  "descendantsStopped": true,
  "profileRemoved": true,
  "fenceInstalled": true,
  "protectionKind": "root-owned-file"
}
```

Ordinary stop frees the canonical connection slot only after a confirmed receipt; it does not permanently revoke the connection version. `not-installed` is allowed only when no provider handle/profile was installed. A `readonly-mount` receipt additionally requires `mountDetached:true`; that field is forbidden for ACL/not-installed receipts. No failed cleanup is converted to a successful handoff.

`POST /v1/projects/{projectId}/private-profile-connections/{connectionId}/revoke` with `{organizationId,ownerId,version,confirmation:projectId}` durably fences **that and all earlier connection versions**, revokes profile generations, then enumerates authoritative sandbox references. It does not trust the API lease table: missing rows are reconstructed from persistent references before cleanup. Flat response: `{ownerId,connectionId,version,fenceInstalled:true,receipts:[...]}`. Partial cleanup returns `REVOCATION_INCOMPLETE`; the fence and active slot remain durable and retryable. Provider archive, delete acceptance and even sandbox GET404 are insufficient for `profileRemoved`: Boat removes the target from lookup before background snapshots/content erasure completes. Custody cleanup uses a separate tracked erase path, not ordinary best-effort `destroy()`. Its operation ID/provider/handle/acceptance state are durably committed to the scope-bound authoritative sandbox reference before the first fallible status poll. Only the matching provider operation (`kind=sandbox`, exact target/operation ID, `status=completed`, valid completion timestamp), plus precise read-only sandbox absence, permits a true removal receipt and slot release. Unknown/error/tombstone states, pending/processing/blocked erasure and poll failures retain the handle, fence and active slot. Restart/retry reconciles the same stored operation, never infers completion from GET404 or sends a replacement DELETE for an already accepted operation. Logical revocation/process stop, selected-file unlink and physical provider-storage erasure remain distinct facts. A pending provider creation without an allocation receipt is never reported as `not-installed`; cleanup remains uncertain and fenced. Allocated handles from initialization errors are retained in the authoritative sandbox reference as well as the normal provider receipt. Creation reservations keep the original key/body/snapshot/capability binding and sticky uncertainty deadline: a changed remaining TTL must hold uncertain, never mint a fresh creation key or replay an unbounded old TTL.

## CLI

`ploy api private-profile` provides `provision`, `metadata`, `lease`, `lease-launch`, `lease-metadata`, `lease-stop`, `revoke`, `capabilities`, `proof`, and `proof-metadata`. Provision/lease JSON is read only with `--stdin`; there is no profile-content argument. The CLI independently whitelists metadata and never prints arbitrary provider/error payloads.

Use `--org` everywhere; `lease-launch`/`lease-stop` require `--confirm <projectId>` and `--sandbox-confirm <externalId>`. `revoke` additionally pins `--owner` and `--version`. Capability/proof metadata reads do not advance or resume anything.

## Hosted proof (dummy data only)

After deployment, the approved target is **new project `00028U2Li9kVGU1PNNny`**. Use only Ploy CLI/API, never fetch the production Boat key or mutate Boat directly. The fixed proof operation creates one small VM with at most a 90-second requested absolute lease, clipped further by the funded policy. This targets under $1, not a billing guarantee. It submits no real credentials or model inference.

Run `ploy api private-profile proof <projectId> <proofUuid> --org <org> --confirm <projectId> --json` to advance the same durable proof ID; use `proof-metadata` to inspect without advancing. Phases prepare a fixed dummy `auth.json`, initialize and inspect real kernel protection, start a dummy actor, archive/resume with a clipped TTL, observe a resumed actor, then observe the protected watchdog's **deadline-bound** stop receipt and provider lifecycle state. Cleanup requires confirmed completed provider-storage erasure. Pending erasure leaves proof phase `cleanup` and availability false; later advancement is cleanup-only, including after lease expiry, with no new VM or prompt replay. Only these protected observations can produce source/template-bound availability evidence. They do not establish provider legal approval or native CLI auth compatibility, and the receipt explicitly does not claim a native prompt-replay test.

Interrupted initializing/transitioning operations fail and clean up rather than replay. An incomplete cleanup must be retried with authoritative revoke for owner `ploy-platform-proof`, connection `proof-<proofUuid>`, version 1; do not abandon an owned VM. A failed proof never enables the feature. The local Docker kernel fixtures prove only local ACL/watchdog and separate Docker mount behavior, not hosted TTL behavior.

## Errors and inability reasons

Private-operation error bodies are `{code}` only; upstream gateway authentication/role responses retain the standard platform status/message. Validation/body errors do not echo rejected input.

- `PROFILE_INVALID` / `LEASE_INVALID` (400): invalid filenames, binding, byte limits, scope reuse or confirmations.
- `PROFILE_NOT_FOUND` / `LEASE_NOT_FOUND` (404): no resource in the authorized project.
- `PROFILE_EXPIRED` / `LEASE_EXPIRED` (409): absolute deadline/buffer exhausted; no resume.
- `PROFILE_REVOKED` / `LEASE_REVOKED` (409): durable connection/profile/lease fence or missing execution authority.
- `CONNECTION_BUSY` (409): another task owns the canonical slot or a scoped operation holds its lock.
- `PROFILE_AUTHENTICATION_FAILED` (409): configured envelope key/binding authentication failed; no plaintext fallback.
- `ROOT_EXEC_UNCONFIRMED` (503): the private provider channel could not confirm its fixed privileged bootstrap. No agent/profile install is admitted.
- `PROTECTION_UNAVAILABLE` (503): missing native policy, current source/template evidence, protected state, tools, kernel denial proof or resume proof.
- `REVOCATION_INCOMPLETE` (409): fencing persisted, but process/storage stop is not fully confirmed. No successful canonical handoff.
- `PRIVATE_PROFILE_OPERATION_UNCERTAIN` (502): transport/initialization outcome needs reconciliation, never blind replay.

Capability reasons include `HOSTED_BOAT_BACKEND_REQUIRED`, `HOSTED_KERNEL_AND_ABSOLUTE_EXPIRY_PROOF_REQUIRED`, and `HOSTED_PROOF_RECORDED`. Proof metadata retains its phase/reason; unsupported root access, kernel protection, resume persistence or provider auto-expiry leaves availability false. Missing observations are inability to prove protection, not a claim that mounts or TTL were verified.

## Storage and verification

In the offline combined integration candidate, generated additive migration `20261031204649_private_profile_execution_leases` descends from preserved broker `20261031180716_repository_broker`, after applied `20261031141528_cloud_foundations` and `20261031164526_sandbox_creation_attempts`. Only the unapplied private `1748` folder was regenerated in this new integration branch; frozen PR heads and applied/broker folders remain unchanged. No snapshot was hand-edited. See `docs/custody-integration.md`; this is not combined production approval. It adds four private platform tables and nullable `sandbox.protected_lease`; no snapshot hand edits, organization limits or unrelated admin changes.

Deterministic suites cover authenticated bindings, scope/deadline idempotency, lost initialization, canonical slot admission, all-lease revoke with lost API rows, retained partial-cleanup fences, read-only status and manager actor boundaries. Opt-in local kernel fixtures: `RUN_PRIVATE_PROFILE_KERNEL_TESTS=1`; actual isolated PostgreSQL fixtures: `PLOY_PRIVATE_PROFILE_PG_TEST=1` with an explicitly owned loopback `ploytest` database. Neither calls a paid model or production provider.
