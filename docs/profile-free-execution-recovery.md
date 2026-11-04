# Profile-free execution/recovery: local design and RED contract

Status: **PROPOSAL ONLY; unavailable**. No backend binding, issuer enrollment,
capability claim, schema change, provider allocation or production action is added.
Base: `5fdd74e5314e749782cbf83c739dd55c6380de8e`; source tree
`bdc1a9dca966433fdfe6c017871ca0ba81343326`. Preserve all 112 applied migration
folders byte-for-byte. Original PRs 644/645 remain unmerged. This work does not
change the released 647 tree.

## Reproduced gap, not a worker permission bug

Run from this worktree:

```sh
node --experimental-strip-types --test scripts/profile-free-recovery.red.mjs
```

The actual `SANDBOX_RUNTIME_CODE`, evaluated in `node:vm`, produces **2 guard
passes and 6 intentional RED failures**: no fresh-attempt factory; `destroy()`
returns no physical-erasure receipt; no fixed pinned recovery controls. Three
additional RED prerequisites name first-controller registration, unregistered ROOT
rejection and old-controller replay fencing. They fail on the actual missing
backend surface, NOT on an implemented controller validator: they do not prove
those security behaviors. The deterministic backend acceptance matrix remains
mandatory before implementation acceptance. Transport
is an in-memory responder, with zero provider/network access. This is a mismatch
oracle against the proposed privileged backend requirements, **not** a request to
add those methods to the customer worker namespace. It deliberately is not named
`*.spec.ts` and does not enter the normal unit suite. A future implementation must
add separate backend acceptance tests, not make these worker-only RED assertions
pass by escalating customer privileges.

Confirmed source connections:

- `packages/shared/src/sandbox-runtime.ts:105-147`: `get`, inspection and ordinary
  commands/files/processes; `destroy` discards the response at lines 142-144.
- `packages/shared/src/sandbox-types.ts:78-113`: no attempt/epoch/boot-bound backend
  factory or positive-deletion DTO. Generic `SandboxClient` is not the new type.
- `apps/sandbox/src/boat-runtime.ts:1472-1578`: existing internal `destroyTracked`
  persists accepted operation before polling, validates provider/handle/kind/id
  and completion time. Reuse this algorithm behind the new authorization, not
  private-profile row semantics. Ordinary `destroy` is insufficient.
- `apps/sandbox/src/private-profile-routes.ts:136-167` and
  `private-profile-runtime.ts:34-38`: existing paths require real profile/lease
  context. Never fabricate a profile, connection, family or version for compute.
- Phantom recovery `2bbce22947be6d55cf37bb82ba3f72e048aece34`,
  `apps/api/src/deployment-recovery.ts:16-35`: `RecoveryExecutionBinding` is an
  unimplemented composition seam, not an available Ploy API. Its `SandboxClient`
  return must become a separate fixed-control binding, with explicit integration
  work and tests on the Phantom side. No casting around protected-file guards.

## Shared authority contract v2 (joint review candidate; supersedes v0/v1)

One project-owned trusted-backend issuer registry is shared with the future
terminal design. Foundation owns terminal-specific children/fencing; this design
owns execution allocation/attempt semantics. Neither branch generates DDL until
this common contract is accepted and a single schema owner is assigned.

Enrollment is operator/project-backend configuration verified by the platform:
organization membership, project and trusted backend deployment/service identity,
owner identity, issuer public key and key revision. An ordinary worker sandbox
JWT, the platform transport token alone, user JSON, tenant labels, an arbitrary
URL/key, or `trusted: true` is **not** enrollment. The broad transport secret is
not tenant authority and never enters a customer worker or VM. Signed backend
assertions travel only over an explicitly trusted service boundary; key material
is public-key-only in the registry. No private signing/provider credentials are
published. Signing uses pinned Ed25519 algorithm/key IDs and canonical JSON hashes
(RFC 8785 + SHA-256, no secret bytes). Reject unknown fields, algorithms, oversized
values, non-safe integers and unsupported versions.

Proposed DTOs, not currently exported or implemented:

```ts
type Purpose = "execution-recovery" | "terminal";
type ExecutionAction =
  | "metadata"
  | "register-initial"
  | "reserve-fresh"
  | "bootstrap-pinned"
  | "transfer-chunk"
  | "restore"
  | "install-current-auth"
  | "start-restored"
  | "load-proof"
  | "stop-and-erase"
  | "erase-status";
interface TrustedBackendIssuer {
  issuerId: string;
  organizationId: string;
  projectId: string;
  trustedBackendOwnerId: string; // Ploy-verified service operator/account owner
  backendPrincipalId: string; // enrolled service identity, NOT task owner
  certifiedResourceOwnerScopeHash: string; // authorized resource-owner mapping
  backendDeploymentId: string;
  keyId: string;
  keyRevision: number;
  publicKey: string;
  purposes: Purpose[]; // explicit enrollment, no wildcard or implicit union
  revision: number;
  status: "active" | "revoked";
}
interface ExecutionParent {
  allocationId: string;
  allocationIssuerId: string; // immutable original resource issuer
  issuerRevisionAtAdmission: number;
  issuerKeyRevisionAtAdmission: number;
  organizationId: string;
  projectId: string;
  taskOwnerId: string; // authoritative opaque Phantom owner claim, NOT operator
  tenantId: string;
  repositoryAuthorizationId: string;
  repositoryAuthorizationRevision: number;
  taskId: string;
  logicalSandboxId: string;
  executionExpiresAt: number; // original absolute deadline, never reissued
  parentContentHash: string;
  parentContentRevision: number; // immutable original admission content revision
  casRevision: number; // mutable fence; NEVER included as immutable parent content
}
interface PhysicalAttempt {
  allocationId: string;
  attemptId: string;
  epoch: number;
  bootId: string;
  physicalSandboxId: string; // new random server-created namespace per attempt
  parentHash: string;
  runtimeSha256: string; // pinned application runner/runtime
  bootstrapSha256: string; // application installer only
  platformControllerSha256: string; // fixed platform controller recipe hash
  predecessorAttemptId: string | null; // null only for separately admitted initial launch
  conversationId: string;
  backupBindingHash: string | null; // recovery binds strict immutable BackupBinding below
  credentialBindingHash: string;
  credentialAuthorizationRevision: number;
}
interface RequestAuthority {
  version: 2;
  issuerId: string; // CURRENT signing issuer, independently enrolled/active
  keyId: string;
  keyRevision: number;
  issuerRevision: number;
  purpose: "execution-recovery";
  allocationId: string;
  attemptId: string;
  epoch: number;
  bootId: string;
  contentHash: string;
  idempotencyKey: string;
  requestHash: string; // canonical action + DTO body, excludes signature
  issuedAt: number;
  expiresAt: number; // authority-class-specific bounds below; never globally ignored
  nonce: string;
  signature: string;
}
interface ReservationAssertion extends RequestAuthority {
  authorityClass: "reservation-intent";
  audience: "ploy:execution-admission:v1";
  action: "register-initial" | "reserve-fresh";
  reservationIntentHash: string; // NO unknown physical ID; known canonical inputs only
  admissionReceiptId: string; // authoritative initial/recovery CAS and budget binding
}
interface ExecutionAssertion extends RequestAuthority {
  authorityClass: "execution";
  audience: "ploy:execution-control:v1";
  controllerInstanceId: string; // verified pinned registration, not request echo
  action:
    | "bootstrap-pinned"
    | "transfer-chunk"
    | "restore"
    | "install-current-auth"
    | "start-restored";
  scopeHash: string; // full assigned immutable parent + physical-attempt tuple
  rootBootId: string;
  credentialBindingHash: string;
  credentialAuthorizationRevision: number;
}
interface CleanupAssertion extends RequestAuthority {
  authorityClass: "cleanup";
  audience: "ploy:execution-cleanup:v1";
  action: "stop-and-erase" | "erase-status";
  scopeHash: string;
  cleanupPrincipalId: string;
  allocationIssuerId: string; // ORIGINAL issuer in resource scope, not signing key
}
interface ReadAssertion extends RequestAuthority {
  authorityClass: "read";
  audience: "ploy:execution-read:v1";
  action: "metadata" | "load-proof";
  scopeHash: string;
  allocationIssuerId: string; // original resource scope; signer may be cleanup/read issuer
}
// Terminal uses its own purpose/action-specialized assertion, not these types.
```

Validation dispatches on literal purpose AND authority class AND action before
checking the bounded body. Terminal assertions use literal `purpose: "terminal"`
and their own disjoint action union. No validator accepts the Cartesian product
of purposes/actions or silently treats a read/cleanup grant as execution.
Resource `ExecutionParent.taskOwnerId` is the actual authoritative opaque Phantom
owner claim; `trustedBackendOwnerId` is Ploy's service-operator owner and
`backendPrincipalId` its enrolled service identity. Platform verifies the enrolled
delegation between these separately certified fields, never same-owner/label
assumptions. Backup `RecoveryContext.ownerId` must equal the authoritative
`taskOwnerId`, not the Ploy service operator.

Proposed concrete backend operation/receipt DTOs:

```ts
interface ReserveFreshRequest {
  assertion: ReservationAssertion; // action reserve-fresh only
  allocationId: string;
  expectedAllocationCasRevision: number;
  expectedParentHash: string;
  target: Omit<PhysicalAttempt, "physicalSandboxId">;
  reservationId: string; // sandbox-only funding, verified with enrolled backend
  admissionReceiptId: string; // committed authoritative Phantom CAS
  predecessorErasureReceiptId: string; // exact old attempt, never boolean proof
}
interface RegisterInitialRequest {
  assertion: ReservationAssertion; // action register-initial only
  originalAdmissionReceiptId: string; // trusted backend's committed FIRST launch
  originalDeadlineReceiptId: string;
  originalFundingReceiptId: string; // FIRST launch policy, not daily0 recovery
  parent: ExecutionParent;
  target: Omit<PhysicalAttempt, "physicalSandboxId">; // epoch=1, no predecessor/backup
}
interface BackupBinding {
  context: {
    tenantId: string;
    ownerId: string;
    taskId: string;
    conversationId: string;
    attemptId: string; // ORIGINAL/predecessor attempt, not fresh target
    epoch: number; // ORIGINAL/predecessor epoch
    generation: string;
    lastSeq: number; // capturedLastSeq in prose, actual RecoveryContext field
    revision: string; // Git revision in actual RecoveryContext
    contentHash: string; // workspaceContentHash, NEVER ciphertext digest
  };
  originalBootId: string;
  savedSessionIdHash: string;
  catalogPublicationReceiptId: string;
  catalogPublicationBoundaryHash: string;
  envelopeVersion: 1;
  envelopeManifestSha256: string;
  ciphertextSha256: string;
  nonce: string;
  tag: string;
}
interface RestoreRecoveryBody {
  backup: BackupBinding;
  exactPredecessorErasureReceiptId: string;
  transferManifestReceiptId: string;
  savedSessionEnvelopeId: string; // private exact saved ACP identity, not public text
  restoreKeyEnvelopeId: string; // bounded private encrypted input, never journal key bytes
}
interface TransferManifest {
  transferId: string;
  scopeHash: string;
  backupBindingHash: string;
  count: number; // 1..256, committed atomically BEFORE chunk writes
  totalEncodedBytes: number; // <=64 MiB
  ciphertextSha256: string;
  chunks: { index: number; encodedBytes: number; sha256: string }[];
}
interface CredentialBinding {
  bindingHash: string;
  authorizationRevision: number;
  source: "ploy_ai" | "api_key"; // unknown/native unsupported -> DENY, not substitution
  accountResourceId: string;
  accountVersion: number;
  accountAuthorizationRevision: number;
}
interface ControllerRegistration {
  registrationId: string;
  controllerInstanceId: string;
  rootBootId: string;
  scopeHash: string;
  platformControllerSha256: string;
  providerHandleEvidenceId: string;
  platformObservationReceiptId: string;
  registrationRevision: number;
  signature: string; // platform-observed identity, never echoed caller identity
}
interface AttemptReceiptBase {
  receiptId: string;
  allocationId: string;
  attemptId: string;
  epoch: number;
  bootId: string;
  physicalSandboxId: string; // assigned server-side before provider allocation
  requestHash: string;
  reservationIntentHash: string;
  assignedScopeHash: string;
  platformAttestationSignature: string; // full assigned physical ID/tuple
  originalExpiresAt: number;
}
type AttemptReceipt = AttemptReceiptBase &
  (
    | {
        state: "reserved" | "allocated" | "unknown";
        controllerRegistration?: never;
      }
    | {
        state: "controller-ready";
        controllerRegistration: ControllerRegistration;
        freshAttestationId: string;
      }
  );
type ErasureReply =
  | { state: "pending" | "unknown"; operationReceiptId: string }
  | {
      state: "erased";
      receiptId: string;
      allocationId: string;
      attemptId: string;
      epoch: number;
      bootId: string;
      scopeHash: string;
      providerOperationId: string;
      providerCompletedAt: number;
      stoppedEvidenceId: string;
      absenceEvidenceId: string;
    };
interface FixedControlRequest {
  assertion: ExecutionAssertion;
  attemptReceiptId: string;
  expectedStageReceiptId: string;
  runtimeSha256: string;
  backupBindingHash: string;
  // Each action has a separate strict bounded body, not arbitrary Record/string.
}
interface RecoveryChunkBody {
  transferId: string;
  index: number; // 0..255
  count: number; // 1..256
  chunkSha256: string;
  transferManifestHash: string;
  ciphertextSha256: string;
  chunkBase64: string; // <=256 KiB encoded; total encoded <=64 MiB
}
interface ControlReceipt {
  receiptId: string;
  scopeHash: string;
  requestHash: string;
  action: ExecutionAction;
  state: "committed" | "unknown";
  stageRevision: number;
  evidenceId?: string;
}
interface AuthSnapshotRequest {
  issuerId: string; // current authorization signer, not original revoked issuer
  allocationIssuerId: string;
  allocationId: string;
  attemptId: string;
  epoch: number;
  bootId: string; // fenced runner boot
  rootBootId: string; // separately pinned controller process boot
  audience: string;
  nonce: string;
}
interface AuthSnapshotBase {
  request: AuthSnapshotRequest;
  scopeHash: string;
  issuerRevision: number;
  keyRevision: number;
  revocationRevision: number;
  parentContentRevision: number;
  allocationCasRevision: number;
  ownerRevision: number;
  repositoryAuthorizationRevision: number;
  credentialBindingHash: string;
  credentialAuthorizationRevision: number;
  credentialCurrent: boolean; // actual account/source/version checked server-side
  expectedStageReceiptId: string;
  controllerRegistrationRevision: number;
  upstreamAuthorizationProofHash: string; // nonce-bound fresh backend proof
  executionExpiresAt: number;
  current: boolean; // derived server-side from committed state, never input
  issuedAt: number;
  keyId: string;
  signature: string;
}
interface ExecutionAuthSnapshot extends AuthSnapshotBase {
  permittedPurpose: "execution-recovery";
  audience: "ploy:execution-control:v1";
  requestedAction: ExecutionAssertion["action"];
}
type TerminalAction =
  | "inspect"
  | "create"
  | "attach"
  | "write"
  | "resize"
  | "terminate"
  | "writer-acquire"
  | "writer-renew"
  | "writer-release";
interface TerminalAuthSnapshot extends AuthSnapshotBase {
  permittedPurpose: "terminal";
  audience: "ploy:terminal-control:v1";
  requestedAction: TerminalAction;
}
type AuthSnapshot = ExecutionAuthSnapshot | TerminalAuthSnapshot;
// Terminal child/writer/controller receipt DTOs remain deferred and NOT frozen here.
```

### Pre-reservation and assigned-scope hashing

`reservationIntentHash` hashes canonical known parent identity/deadline, target
without physical ID, original/recovery admission receipt, exact predecessor erase
receipt (recovery only), action and idempotency/content hashes. It MUST NOT hash a
physical ID that does not exist. Platform verifies the pre-ID assertion, commits
its new random physical ID and returns a signed attestation of BOTH that intent
hash and `assignedScopeHash` over the full immutable assigned tuple. Every later
control, snapshot and erase proof requires the assigned hash/physical ID and
pinned ROOT boot/audience. A reservation assertion cannot authorize a later phase,
and an assigned attestation cannot reserve another resource. Same key/different
intent conflicts; same committed intent reads its receipt, never allocates again.

### Initial registration is not recovery or retrospective adoption

`registerInitial` is a separate trusted backend operation before the FIRST provider
create. Backend's original durable first-launch admission fixes owner, project,
repo, tenant, task/conversation, initial attempt/epoch=1/boot, and original execution
deadline from its execution allocation policy. First-launch funding receipt must
prove the actual initial policy's sandbox AND turn admission/debit; it is NOT the
recovery sandbox-only/daily0 receipt. Platform verifies that committed
receipt/deadline/funding and atomically creates the immutable parent+initial attempt
mapping, before any allocation. Parent allocation ID is deterministically derived
server-side from enrolled issuer+original admission ID (known before physical ID
assignment); it is not a caller-chosen provider namespace. Positive original
admission is required, not merely DB absence or namespace404. One initial identity
per owner/tenant/task; existing parent, previously launched task, recovery admission,
expired deadline or unmappable legacy guest cannot enter this path. Exact duplicate
initial intent reads the original receipt, never creates another actor.
`reserveFresh` ALWAYS requires that existing parent plus exact predecessor erase
receipt and authoritative recovery CAS; initial registration cannot be used to
skip old stop/erase. No backfill/adoption or relabeling of existing tasks.

### Expiry-specific read and cleanup authority

Reservation/execution assertions must be unexpired and have `expiresAt <=` the
original execution deadline; expiry never gets ignored globally. Read/cleanup
assertions are freshly signed, independently authorized grants with at most 30 s
lifetime, bound to the original recorded scope and bounded retention policy. They
may remain valid after execution expiry only to observe evidence or retire that
resource. Revoked issuer/key, owner or repository authority blocks normal backend
grants; after revocation only a separately enrolled CURRENT platform cleanup/read
issuer/principal with an audited original-resource authorization may reconcile.
RequestAuthority.issuerId/keyId/keyRevision/issuerRevision identify that current
signer; allocationIssuerId and immutable issuerRevisionAtAdmission/
issuerKeyRevisionAtAdmission identify the ORIGINAL resource scope. Never sign
with the revoked original key or confuse admission revisions with current
signing/revocation state. This does not grant execution after revocation. Expired execution
tokens, old signed snapshots and the platform transport token alone are rejected
on these endpoints too. Read cannot mutate; `erase-status` polls only the persisted
operation ID, never reissues DELETE; cleanup can stop/erase the recorded resource,
never allocate/resume/install/start/renew or change its immutable mapping.

`metadata` is read-only even when its attempt is unknown. `eraseStatus` reconciles
only an already journaled provider operation; it cannot issue DELETE or wake a
machine. The legacy Phantom `stopAndDelete` adapter may translate only an `erased`
reply into its opaque deletion reference, never `pending`, `unknown` or
`stopped`. Cleanup authorization remains scoped to the original attempt after
normal execution authorization expires; it cannot resume/start/install auth.
A revoked issuer/key cannot authenticate cleanup: only an independently authorized
platform cleanup principal may finish that recorded attempt's stop/erase journal.
Each fixed action has its own allowlisted schema and expected prior stage.
`restore` requires `RestoreRecoveryBody`, not the generic fixed-control fields
alone. `BackupBinding.context` mirrors actual Phantom `RecoveryContext` at
`packages/runtime/src/recovery.ts:39-50`. Validate its exact predecessor plus
original boot/generation/saved-session/catalog-publication/envelope binding.
Workspace content hash, canonical envelope-manifest hash and ciphertext SHA-256
are three distinct checks; never overload `archiveContentHash`. Atomically commit
the exact chunk manifest (all indices/lengths/count/total/digests) before transfer.
Same generation/context cannot be overwritten, and an archive of any older attempt
cannot satisfy the exact predecessor. Private saved ACP identity must hash-match
the binding and the authenticated decrypted archive before restore or load.
`install-current-auth` uses a short-lived private encrypted envelope bound to the
attempt/stage; journaling hashes the ciphertext/metadata, never records raw secret
bytes or a user-supplied path. Restore keys follow the same non-logged transport.

All identifiers are bounded opaque strings, hashes are lowercase SHA-256 and
numeric counters/times are validated safe integers. Epoch/boot are never reset
for an expired or missing target. ROOT control sequences are bounded; exhausted
sequences fail closed, never wrap (terminal's existing 10001 exhaustion stays
terminal-owned). Server re-derives the complete tuple from committed mappings and
compares every signed field. `scopeHash` does not replace scope validation.

Purpose/audience isolation is mandatory: `execution-recovery` grants no terminal
inspect/create/attach/write/resize/terminate/writer-control; `terminal` grants no
allocation/resume/expiry extension/recovery/root execution. A terminal child binds
one already verified running ROOT controller and opaque terminal IDs to this
parent. It cannot create an execution parent. No arbitrary ROOT command/path,
callback URL, package install, supplied script or general `rootExec` endpoint.

### Canonical inputs, immutable content and mutable fences

Use a tested actual RFC 8785 implementation: UTF-16 code-unit property ordering,
ECMAScript/JCS numeric rendering, duplicate-key rejection at JSON parsing, no
NaN/Infinity, strict known schemas and safe-integer limits. No `localeCompare`,
free-form JSON, insertion-order JSON.stringify shortcut or ad hoc serializer.
All hashes are SHA-256 of UTF-8 JCS bytes with explicit domain+version:

- `requestHash`: `{domain, action, authorityClass, businessBody}`; businessBody
  EXCLUDES the entire assertion and transport/signature fields, avoiding a
  self-reference through `requestHash` or the assertion signature.
- `reservationIntentHash`: immutable known parent fields/parent-content hash,
  target WITHOUT physical ID, original-or-recovery admission/funding receipts,
  exact predecessor erase reference (recovery only), idempotency key and request
  hash. No assigned physical ID, platform receipt, ROOT boot or resulting hash.
- `parentContentHash`: immutable original admission fields including identities,
  original deadline and parentContentRevision; excludes its own hash, mutable
  casRevision, current authorization snapshots, stage journals and signatures.
- `assignedScopeHash`: parentContentHash + full assigned PhysicalAttempt tuple;
  excludes the resulting hash and platform attestation/signature. Later ROOT
  controls additionally bind the verified controllerInstanceId/rootBootId.
- `backupBindingHash` and transferManifestHash: their exact strict DTOs, excluding
  resulting digest/receipt/signature fields; workspace content and ciphertext
  hashes remain explicitly distinct.

Sign the full exact assertion JCS object EXCLUDING only its signature (its
requestHash is already computed from the separate business body). Snapshot signed
bytes are the full purpose-specialized snapshot object EXCLUDING only signature;
this includes echoed request/nonce, action, stage, all revisions/currentness and
upstream proof hash. Upstream signed proof follows the same rule. Unknown/missing
fields are errors, not silently dropped. Domain/version/audience mismatches deny.
Immutable parent-content revision is not the mutable allocation CAS revision;
authorization refresh never rewrites original deadline/content/owner fields.

### Revocation/auth snapshot (shared with terminal)

Proposed private read-only `authSnapshot` request contains audience, ROOT boot,
nonce and exact allocation/attempt/epoch/issuer tuple. Server returns an Ed25519
signed snapshot echoing those fields plus committed issuer/key/revocation
revisions, active owner/repository authorization, allocation deadline and current
attempt state, requested action/expected stage, and backend-derived pinned
credential-binding hash/authorization revision/currentness. CredentialBinding
pins actual source/account-resource/version/authorization revision without secrets;
server rechecks actual current account/source/version before BOTH secret install
and start, including queued operations. Replacement/revocation/unknown/native
source denies without substitution. Credential revocation is not a VM stop receipt.

Authority sources are deliberately split: Ploy reads CURRENT committed own
issuer/key/revocation, delegation, allocation/attempt/CAS and verified controller
registration from its platform ledger. Phantom is authoritative for opaque task
owner status/revision, repository authorization/revision and credential-binding
registry/current account/source/version. For EVERY snapshot request Ploy obtains a
new nonce/audience/scope-bound signed read-only authorization proof from the
registered backend, whose implementation must read its current committed store,
not cached startup labels. Ploy verifies that proof against the enrolled public
key and exact delegation, includes its digest/revisions in the platform snapshot,
and denies missing/uncertain/stale/upstream failure. ROOT's request-start <=250ms
budget includes this upstream round trip; cached old backend proofs cannot create
fresh permission. The claimed freshness is committed registry authorization, NOT
live vendor-token validity or an instantaneous external-provider revocation check.
If upstream proof cannot fit the budget, availability fails closed; do not stretch
250ms or claim Ploy's ledger independently knows Phantom's current owner/account.

Controller identity is read from verified allocation-time minimal platform
controller registration and ROOT inventory/recipe attestation stored against the
assigned physical attempt, not the later application bootstrap stage,
not copied from the requesting assertion. `current === true` AND
`credentialCurrent === true` are mandatory for execution. Verify exact nonce,
purpose/action/audience, parent-content revision/hash, mutable CAS/attempt fence,
registered controller/rootBoot/stage, issuer/key/revocation revision, and
owner/repo/credential revisions against the current platform+upstream proofs and
pinned invocation. Invalid/missing fresh snapshot clears ALL prior permit/cache;
a failed refresh must never fall back to the last valid snapshot.

Exact purpose/audience map: reservation intent -> execution-recovery +
`ploy:execution-admission:v1`; execution controls/snapshots -> execution-recovery +
`ploy:execution-control:v1`; cleanup -> execution-recovery +
`ploy:execution-cleanup:v1`; read/proof projection -> execution-recovery +
`ploy:execution-read:v1`; terminal actions/snapshots -> terminal +
`ploy:terminal-control:v1`. Execution snapshots cannot carry terminal actions, and
terminal snapshots cannot carry ExecutionAction or recovery writer authority.
Terminal child/controller/writer receipt design is deferred to foundation and is
NOT frozen by this common-authority proposal; it does not block the shared issuer
registry design freeze. No wildcard audience or purpose conversion. No secret/token fields. This endpoint cannot allocate, wake,
refresh credentials, touch idle timestamps or extend expiry.

ROOT pins the registry/audience via trusted bootstrap, records **request-start
monotonic time**, and accepts an echoed-nonce verified response only while age is
at most 250 ms. `receivedAt + 250 ms` is expressly invalid. Cache is memory-only
and cleared on restart. Reject clock/nonce/key/revision mismatch, stale responses,
network errors and revoked/superseded attempts. Revalidate before every queued
mutation and continuously during output/resize/terminate; stop streaming or reject
the operation when freshness is lost. ROOT boot/audience is never silently rebound
after controller restart: old controls cannot act in a new boot. Only completed
receipts may be read; unknown restore/start cannot be replayed. `loadProof` is
read-only projection of actual signed runner claim -> exact saved ACP load ->
ordered flush -> durable matching ready receipt; it cannot trigger load/start or
trust a caller boolean. This is a bounded freshness contract, not
an instantaneous revocation guarantee. Platform admission also reads current
committed authorization; ROOT freshness does not bypass server checks. No
worker-supplied key/URL/claims establish trust.

## Minimal ledger proposal (no generated SQL)

Three proposed additive tables, independently of the seven custody tables:

1. `trusted_backend_issuer`: shared registry above; unique organization/project/
   owner/backend-deployment/issuer; public key material and monotonically versioned
   revocation. Terminal must reuse this table rather than fork an issuer table.
2. `execution_allocation`: immutable parent binding and original deadline, current
   attempt ID, status/revision and authoritative admission receipt/hash. Unique
   `(organization, project, owner, tenant, task, logical sandbox)`. Owner transfer
   fences this allocation; it cannot rewrite the immutable owner or deadline.
3. `execution_attempt`: immutable attempt tuple, globally unique physical namespace,
   provider handle/fingerprint/create-idempotency key, CAS revision and bounded
   per-stage journal slots (create/controller-install/application-bootstrap/
   transfer/restore/auth/start/load/stop/erase). Unique `(allocation, epoch)` and `(allocation, attemptId)`; unique
   non-null provider handle and ROOT boot identity in the appropriate provider/
   project scope. An active-slot constraint prevents overlapping unfenced actors.
   Journal slots contain exact request/body hashes, intent state, opaque evidence
   references, provider operation ID and accepted/completed timestamps. No secrets,
   archives, private keys or arbitrary logs. Chunk coverage is bounded to 256
   entries. Same key/different hash conflicts; uncertain intent never resets.

A separate operation table is not needed for the bounded v2 workflow: one slot
per named stage and a bounded chunk manifest suffice. If later requirements need
unbounded operations, review a fourth append-only journal explicitly rather than
silently append unbounded JSON. Provider accepted-delete operation identity must
commit before the first fallible poll. Stop and erase receipts are distinct.
Terminal writer leases/receipts are separate terminal-specific children, not
additional authority in the allocation JSON.

Existing `sandbox` row remains the provider record and references the unique
physical namespace, not the logical task ID. Reservation writes attempt mapping
and sandbox-only intent durably before provider create. Adopt no legacy resource
without an original trustworthy allocation mapping. No new columns/constraints
are proposed on custody tables. No dropping/renaming/regenerating any of the 112
applied migrations. After design approval, one schema owner syncs current main,
generates one additive successor with real Drizzle, checks its single-parent graph
and full-chain fixture. Do not generate parallel terminal/recovery ancestry.

## Allocation-time controller authority (selected path B; no first-bootstrap cycle)

`registerInitial`/`reserveFresh` uses reservation-intent authority, which does NOT
claim an existing ROOT/controller identity. As part of the platform-owned provider
allocation pipeline, AFTER assigned physical mapping/handle are durably committed,
the platform installs and independently attests one MINIMAL PINNED PLATFORM
CONTROLLER from its trusted allowlisted recipe. The platform provisioning service
uses its own internal provider authority and fixed installer, not a backend/user
ROOT command, script, path, callback or echoed registration claim. This is a
proposed new private allocation capability, NOT an API the current SDK provides.

Commit controller-install intent/source hash BEFORE execution. Verify actual
provider handle, exact assigned attempt/recipe hash, clean no-agent target and
platform-observed controller process boot/instance with a fresh platform challenge;
commit signed ControllerRegistration and fresh-state attestation before returning
`state: controller-ready`. Only this receipt exposes a usable fixed-control handle.
Reserved/allocated/unknown receipts have NO controller registration and cannot
satisfy ANY ExecutionAssertion. No credential, archive, agent or application
runtime is installed during this minimal-controller stage. Its trust anchors and
service route are pinned platform configuration, not caller input.

If controller installation/observation/persistence is uncertain, keep the attempt
held and expose read-only unknown metadata; never call application bootstrap,
retry install, substitute a new controller or fabricate rootBootId to make progress.
Completed exact receipts may be read idempotently. Later `bootstrapPinned` is
ONLY APPLICATION runner/runtime install/verification through this existing pinned
controller and cannot change its code, instance, boot or registered audience.
Every later execution control/snapshot requires the exact committed registration.
Controller process restart invalidates the old registration: old controls cannot
rebind to the new boot, and no in-place re-enrollment is specified in v2. Unknown
restore/start stays held. A future recovery of that actor requires separately
reviewed stop/erase/admission, not automatic registration renewal. ROOT controller
availability is never inferred from application-runtime hash or a caller echo.

## Ordered recovery protocol and fixed controls

1. Backend resolves immutable owner/project/tenant/task/repository mapping and
   original allocation. Read-only metadata/inspection first: no generic ensure,
   create/resume, token refresh or budget purchase. Look up an already committed
   operation receipt before rejecting an old-epoch retry, but only in its exact
   original immutable scope. A receipt never authorizes a different attempt.
2. Verify current owner/repository/current credential authorization and closing/
   expiry state. Positively stop the old actor; record provider stop evidence.
   Invoke internal `destroyTracked` against the recorded handle, persisting its
   receipt per attempt. Require completed matching kind/target/operation/time AND
   non-waking provider absence before issuing `erased` evidence/releasing the old
   resource hold. Archive, accepted DELETE, missing DB row, GET404 alone or timeout
   is not erasure. Pending/blocked/transport uncertainty keeps the hold. Persisted
   operation retry polls the same operation, never DELETE again.
3. Only then reconcile old turn usage and sandbox funding, reserve sandbox-only
   capacity (`heldSandbox=true`, `heldTurn=false`, daily turn debit=0), and perform
   authoritative Phantom CAS of attempt/epoch/boot, owner/repository/credential/
   sequence/revision/content guards. Budget/CAS are separate services: persist
   intent/results and hold uncertain outcomes; no distributed-atomicity claim.
4. After successful CAS, request one physical attempt with its signed committed
   admission receipt. Platform verifies it through the enrolled backend authority,
   not a caller boolean. Commit request hash, unique physical ID and creation
   fingerprint before provider create; commit allocated handle before readiness.
   Unknown create reconciles this exact key/body only, never a second allocation.
   Every create/resume clips provider TTL to the SAME original deadline; reject
   closing/expired before funding or provisioning. Unknown state retains holds.
5. `bootstrapPinned` ONLY installs/verifies the pinned application runner/runtime
   through the ALREADY registered minimal platform controller produced in step4.
   It cannot install, replace, restart or rebind the platform controller. Verify
   application runtime/inventory hashes before any private transfer. Attest the allocated target is AGENT-never-started (its minimal controller
   already runs), with clean checkout and absent agent state. This is a dedicated fresh-restore guard, not
   relaxed generic ensure or a falsified `pending -> missing` inspection result.
6. `transferRecoveryChunk` accepts private bounded opaque archive data at fixed
   root0600 files: maximum 64 MiB encoded, 256 chunks of at most 256 KiB, bound to
   exact archive hash/attempt and committed chunk manifest. Keys are bounded
   private inputs, never shell arguments/env/logs. Transport authentication is
   not agent credential injection; the existing profile 65536-byte payload is not
   an archive transport. Fixed paths/owners, no symlinks/traversal/archive escape.
7. `restoreRecovery` verifies tenant/authoritative owner/task/conversation/original
   attempt/epoch/generation/captured sequence/Git revision/content binding before
   auth-free store restore. Preserve saved ACP session ID and usage baselines;
   new journal sequence=1/ACK=0 and no saved dispatch maps. No conversation-new,
   session-new fallback or prompt replay. Root started receipt prevents restore
   replay even after response loss. Unknown restore is quarantined, not retried.
8. Only AFTER auth-free restore, `installCurrentAuth` resolves freshly authorized
   credentials and writes scoped files/token via fixed private control, not
   restore archive or caller `env`. `startRestored` accepts only the pinned runner
   spec and current fenced token. It does not accept an arbitrary command.
9. Completion requires the new signed runner claim, exact saved ACP session load,
   ordered notification flush and matching durable recovery/ready ACK. A running
   process is insufficient. An uncertain start/load holds the actor and admission;
   never issue another prompt or start another attempt to mask uncertainty.

Proposed backend surface: `registerInitial`, `metadata`, `reserveFresh`, `bootstrapPinned`,
`transferRecoveryChunk`, `restoreRecovery`, `installCurrentAuth`, `startRestored`,
`loadProof`, `stopAndErase`, `eraseStatus`. `reserveFresh` returns a scoped opaque
attempt handle plus attestation, NOT the ordinary mutable `SandboxClient`.
Stop/erase replies are `pending | unknown | erased`; only `erased` contains a
server-stored evidence reference bound to the complete original tuple and provider
operation. Phase methods return receipt references, not secret bytes or arbitrary
command output. All mutation receipts have bounded idempotency/content hashes.

## Required deterministic acceptance matrix before implementation approval

- Issuer not enrolled/revoked, wrong owner/org/project/tenant/repository/purpose/
  audience/key revision/attempt/epoch/boot/hash: deny before side effects.
- Worker token and transport token alone: deny; terminal cannot allocate; recovery
  cannot create/attach/write a terminal; never expose generic ROOT control.
- Snapshot delayed beyond request-start+250 ms, replayed nonce, restart, queued
  operation after revoke, stream freshness loss: deny/stop without renewal.
- Deadline elapsed before funding/CAS/create, resume near expiry, old receipt
  replay after epoch advance, duplicate ID with changed hash, counter exhaustion:
  no new provider resource, deadline, prompt, conversation or turn charge.
- Old running/transitioning/unknown stop, archive, accepted/pending/blocked delete,
  status outage or GET404 without completed operation: hold funding and actor.
- Crash after delete accepted/before poll: durable operation ID, one DELETE total;
  exact completed operation+non-waking absence required for hold release.
- Two recovery CAS racers: one target; unknown create/install/restore/start ACK:
  fenced hold, no adoption/replay/second allocation; receipt read before old fence.
- Archive oversize/chunk conflict/symlink/hash/runtime/inventory mismatch: no
  credential write or runner start. Auth-free restore precedes current auth.
- Saved ACP load fails, changed conversation/session, usage flush incomplete or
  ACK absent: no `ready`, no fresh conversation or prompt replay.
- Sign reserve before physical-ID assignment, retry before/after assignment,
  replay reservation grant as later control or substitute another physical ID:
  pre-ID intent/full-assigned attestation separation, one allocation only.
- Expired execution token on cleanup/read, revoked issuer/key/owner/repo, pending
  erase past deadline: only fresh independently authorized cleanup/read grant;
  preserve same recorded operation and never reissue uncertain DELETE.
- Initial-vs-recovery relabel, duplicate original admission, legacy namespace404:
  reject new parent/epoch1 shortcut; no stop bypass or retrospective adoption.
- Credential account/version changes between snapshot and queued install/start:
  current binding/hash/revision mismatch denies BEFORE secrets or process start.
- Wrong generation/original epoch/boot/saved-ID/catalog boundary/nonce/tag or
  ciphertext-vs-workspace hash substitution: reject restore; no manifest overwrite.
- First allocation before any ROOT claim: only platform's fixed minimal-controller
  pipeline can produce controller-ready + observed registration; application
  bootstrap cannot establish its own controller authority. Missing/uncertain
  registration blocks ALL execution controls and secret/archive writes.
- Caller-supplied or stale old controller identity on first/app bootstrap: deny;
  later app bootstrap cannot replace/rebind/restart the minimal controller.
- Controller restart changes ROOTboot/audience: completed receipt reads only,
  unknown restore/start held and never replayed; loadProof cannot initiate load.
- Cleanup/read after original issuer revocation: current independent authorized
  signer is verified against CURRENT registry; original allocation issuer and
  admission key revisions remain immutable resource scope, never signing authority.

`privateAttemptLeases`, `positiveDeletionReceipts` and
`hostedSameSessionRecovery` remain unavailable. Deterministic contracts do not
constitute hosted proof. A separately approved host-loss drill, supported actual
agent version/model and same-session/usage/deletion evidence are prerequisites
for any future availability claim. Codex/native-provider gaps are not bypassed.
