# Local execution Root primitives

Status: **internal, unmounted and unavailable**. These primitives implement part of
`profile-free-execution-recovery.md`, not a provider execution capability. No HTTP
route, issuer enrollment, VM allocation, application bootstrap, archive transfer,
credential install, runner start, storage erasure or hosted proof is added.
Registration/client/vector contracts at `f15f6268` remain unchanged.

## Boundaries

- `execution-controller-install.ts` contains a self-contained Linux root-only
  helper. It installs only a fixed root-owned controller and private socket under
  `/run/ploy/execution-controller`. Exclusive admission survives failed or uncertain
  installs: there is no reinstall, restart, rebind or deadline update operation.
- Installation binds organization/project, allocation/attempt/epoch, intended
  runner boot, private physical namespace, assigned-scope hash, helper recipe hash
  and original absolute deadline. Actual controller instance and Root boot are
  generated inside the observed process, not echoed from installer inputs.
- Challenge observations check the actual root process UID, fixed command line,
  process start identity, protected helper hash, no-agent target and deadline.
  Root-only files/socket, ancestor checks, exclusive no-follow single-link files
  and bounded canonical JSON reject untrusted-UID writes, symlinks and duplicate
  keys. Challenges are single-use and bounded; wall and monotonic deadlines apply.
- The helper's local `controller-ready` observation is **not** a signed platform
  ControllerRegistration, backend grant or usable fixed-control handle. Every
  advertised application/recovery capability remains false. It has no broad
  platform secret, application credentials, arbitrary root command or callback.

## Root authorization and platform snapshot

`execution-root-authorization.ts` pins independently signed installed controller
identity and the platform evidence key. Each invocation includes exact actor,
parent, physical attempt, Root boot, stage, request hash, credential binding,
policy publication/revision and mutable authorization/CAS revisions.

Root generates a new nonce and obtains a signed platform snapshot. Independently
trusted CURRENT key reads before and after the snapshot are mandatory; the snapshot
signer cannot vouch for its own non-revocation. No current-key transport is installed
by this unit. Root never receives a server keystore alias or platform signing key.

The **same request-start 250 ms budget** includes key reads, platform/Source round
trips and response verification. Queue effects and streams must call the returned
permit's `assertFresh` at their actual use sites. Failed refresh, clock/freshness
failure or explicit invalidation quarantines prior permits; no last-good fallback.
A new process cannot renew the old controller registration.

`execution-root-snapshot-service.ts` is an internal read-only implementation, not a
route or execution endpoint. It reads the current issuer/allocation/attempt under
the allocation lock, validates the committed controller-install evidence digest,
exact immutable tuple, original deadline, current CAS and expected prior stage,
and requires an **exact persisted own mutation intent** before effect authorization.
Unknown, closed, unmapped, mismatched or unrelated pending operations deny.
`transfer-chunk` deliberately denies until its bounded manifest/chunk effect
commitment is wired; no preflight snapshot is an effect permit.

The service uses the existing real signed `ExecutionProofClient` protocol to ask
Source for a fresh `current-authorization` proof carrying Root's nonce. Source must
read actual current owner/repository, credential, policy and funding/registration
state; failure or uncertainty denies. The platform verifies signatures and pinned
policy/authorization revisions, rereads current registry/CAS state, then signs the
nonce-bound snapshot. Source HTTP implementation `5469b08` was independently reported
by its owner; local tests here use a synthetic cryptographically authenticated Source,
not a claim of live Source integration.

## Bounded platform-only Root adapter

`execution-root-platform.ts` composes the actual persisted registry/CAS and committed
controller evidence with the existing signed Source snapshot service. It independently
rereads current keys and state before and after proof issuance. One request-start
250 ms wall/monotonic budget includes initial database reads, signing lookup and
verification; each held-lock assertion also checks that same budget after awaits.
A timed-out lookup cannot continue into later lookups or publish a usable permit.
Same-allocation refreshes invalidate earlier permits, including failed refreshes;
unrelated allocations cannot invalidate each other. Freshness failures latch, so a
recovered clock cannot revive a rejected permit. The generation cache is bounded;
only expired entries are reclaimed. A new scope is refused at live capacity, so
unrelated failed requests cannot evict a still-valid permit.

This is platform-side composition only. The caller's pin/hash must already come from
an authenticated backend invocation; this adapter does not authenticate commands,
install a Root guest transport, mount routes or dispatch any operation. All runtime
capabilities remain false. An effect caller must release its durable claim lock
before this adapter reacquires the non-reentrant allocation lock, and must preserve
exact post-claim CAS/intent provenance. The wire proposal is a separate review
candidate, not an implemented execution assertion.

## Existing-handle controller registration caller

`execution-controller-service.ts` composes the real persisted ledger, current
signed Source initial/recovery-admission proofs, server-only signers and the fixed
Boat IO port. It requires an already committed physical create handle/receipt;
it does not allocate or adopt a VM. Every inspection, private write and installer
command rechecks the actual lock/store and a fresh signed Source proof. A proof
cannot replace the original allocation actor or parent hash/revision. Its retained
wall/monotonic lease is checked after awaited reads, immediately before and after
IO, before evidence signing/CAS, and after lock release before returning a receipt.
The real store rechecks that lease around transactional awaits. A separate
synchronous held-scope assertion comes from the actual store's immutable
AsyncLocalStorage context, not an execution permission boolean. It is checked
after awaited reads and after each runtime method lookup before invocation;
error and unexpected-end events latch authority loss. Only time freshness is
checked after a healthy lock release. Losing PostgreSQL authority or proof
freshness during staging prevents later installer dispatch;
expiry after physical IO retains unknown/hold and never replays installation.

Installation intent is durable before IO. Readiness is signed only after fresh
post-observation checks, and the full assigned signed evidence/digest is committed
once in the bounded attempt journal. Lost provider or persistence acknowledgements
never replay installation; completed receipts are reread only with current
admission. Evidence cannot be cleared or replaced. No server signing key enters
the VM file channel. The composition remains unmounted and unavailable; missing
server-only controller signer material denies before intent/IO. No key enrollment
or production configuration is performed by this code.

## Private physical-create caller

`execution-allocation-service.ts` composes actual Source proofs, the real persisted
store and `BoatRuntime.launch` using only an exact server-owned minimal native
recipe. Missing recipe, changed snapshot/helper/policy pins, missing signers,
reuse handles or application environment deny. The restrictive private runtime
mode uses empty env plus `noEnv`, never project bootstrap/resume/name mutation.
Known handle custody is committed before readiness; only then can the separate
controller-install phase obtain its own lock and fresh admission.

The exact provider request hash, idempotency key, immutable recipe and TTL context
are durable before the sole POST. A post-commit store reread detects pending PG
termination, followed by the synchronous ALS/time fence after SDK method lookup.
Unknown POST/ACK or unresolved custody never replays POST, adopts a different VM
or releases the original hold. A known persisted receipt is reread only with
current Source authorization. Concurrent legitimate termination shares the same
allocation lock, so it cannot discard custody while the creator still holds it.

Requested relative TTL reserves the entire Source dispatch window plus Boat's
actual 120-second client provision budget. It never mutates a frozen request to
fit a late clock. This does **not** prove provider `acceptedAt` or absolute VM
expiry: a late/ambiguous server acceptance may outlive the client timeout. The
receipt explicitly reports `providerExpiryVerified: false`. Original application
absolute deadline enforcement and confirmed physical/storage deletion remain
independent requirements; this code must not enable hosted execution by itself.

The real-store provisioner factory is runnable in deterministic tests, but remains
unmounted and requires server-only signer/recipe configuration. No deployment,
configuration, vendor approval or key enrollment is performed here.

## Deterministic verification

From this isolated worktree, no provider access is needed:

```sh
PLOY_EXECUTION_LEDGER_PG_TEST=0 RUN_EXECUTION_CONTROLLER_KERNEL_TESTS=0 \
pnpm exec vitest run --no-file-parallelism \
  packages/sandbox-core/src/execution-root-authorization.spec.ts \
  packages/sandbox-core/src/execution-root-snapshot-service.spec.ts \
  apps/sandbox/src/execution-controller-install.spec.ts \
  apps/sandbox/src/execution-controller-runtime.spec.ts \
  apps/sandbox/src/execution-controller-service.spec.ts \
  apps/sandbox/src/execution-allocation-service.spec.ts \
  apps/sandbox/src/execution-root-platform.spec.ts
```

The helper syntax/hash case runs normally; Linux kernel cases require explicit
`RUN_EXECUTION_CONTROLLER_KERNEL_TESTS=1` and locally available
`node:22-bookworm-slim`. The fixture uses labeled owned containers, no network,
no image pull, and removes each container. Kernel tests do not prove provider or
hosted behavior. Full database tests use separately owned PostgreSQL/Redis fixtures.

Remaining integration is explicit: gated workflow/private-route dispatch,
a fixed authenticated Root snapshot/trust route, queued fixed controls with
use-site freshness checks, bounded private recovery
transfer, auth-free restore/current-auth/start/load/publication, tracked physical
erasure and the actual Phantom adapter. None may be inferred from these tests.
