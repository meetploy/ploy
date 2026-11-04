# ExecutionAssertion wire proposal

Status: LOCAL SOURCE-ONLY REVIEW PROPOSAL. Not an implemented DTO, endpoint, signing operation, Root command or availability claim. Preserves frozen design SHA256 `85f93b39e40a116c6dfc2510179d1122cfca6114aa7b1c295f72836f0212ab5a`, especially lines 136–176, 325–340 and 500–528. No new roles, keys or enrollment.

## Exact envelope and identity

`FixedControlRequest = { assertion, attemptReceiptId, expectedStageReceiptId, runtimeSha256, backupBindingHash, body }`, with every object strict. `backupBindingHash` retains the frozen required string type and must equal the immutable committed backup hash. Initial bootstrap has no backup binding in current admission: that initial variant is explicitly UNSUPPORTED pending joint clarification; do not invent a sentinel hash, accept null or claim the contradiction is resolved. `body` is the action-specific object below. No caller command, path, URL, callback, environment or provider selector.

`assertion` contains exactly:

- `version: 2`, `authorityClass: "execution"`, `purpose: "execution-recovery"`, `audience: "ploy:execution-control:v1"`.
- `issuerId`, `issuerRevision`, `keyId`, `keyRevision`, `registryRevision`: CURRENT enrolled signing identity; existing `backend-response` role, not `platform-request` or a new role. Revisions come from current public trust, not the three-field private signer configuration.
- `allocationId`, `attemptId`, `epoch`, `bootId`, `contentHash`, `controllerInstanceId`, `scopeHash`, `rootBootId`, `credentialBindingHash`, `credentialAuthorizationRevision`, `action`, `idempotencyKey`, `requestHash`: retain the frozen ExecutionAssertion fields. Equality to the authoritative assigned subject/store is mandatory. `scopeHash = assignedScopeHash`; `contentHash` must equal actual `attempt.binding.source.contentHash`, not `pin.subject.contentHash` (absent), parentContentHash, an archive/ciphertext digest or the mutable allocation CAS.
- `pin`: EXACT existing `executionRootAuthorizationPinSchema`; no new actor object. Its `subject` is EXACT existing `currentAuthorizationSubjectSchema`, including verified ControllerReadyEvidence and actor/tenant/task/repository/conversation/epoch/boot/controller/content/deadline bindings. `action = pin.subject.executionAction`; all duplicated scope/credential/controller fields above must match that subject. Pin policy/current-owner revisions are not aliases for issuer/key/registry revisions.
- `issuedAt`, `expiresAt`: safe integer epoch milliseconds; `issuedAt <= now < expiresAt`, lifetime at most 30,000ms and `expiresAt <= pin.subject.executionExpiresAt`.
- `nonce`: canonical 32-byte base64url (43 characters); `signature`: canonical Ed25519 base64url (86 characters).

IDs/hashes/revisions use the existing strict protocol primitives. Existing backend-response metadata must match CURRENT issuer/revision/key/revision/registry/revision, active status, org/project, deployment, delegation and original allocation issuer. No customer-selected key, public key or status is trusted. The exact enrolled SPKI must match the server-only signer. Read/cleanup/reservation/registration/proof/ready/snapshot/terminal messages cannot satisfy this schema.

## Strict business bodies

These are proposed fields, not implemented operations. All byte lengths and indices are bounded safe integers. Existing authoritative receipts/manifests supply their values; a matching caller digest alone is insufficient.

| action | exact body fields |
| --- | --- |
| `bootstrap-pinned` | `bootstrapSha256`, `applicationRuntimeSha256` |
| `transfer-chunk` | EXACT frozen RecoveryChunkBody: `transferId`, `index` (0..255), `count` (1..256), `chunkSha256`, `transferManifestHash`, `ciphertextSha256`, `chunkBase64` (canonical base64, at most 256 KiB encoded) |
| `restore` | EXACT frozen RestoreRecoveryBody: `backup` (EXACT frozen BackupBinding), `exactPredecessorErasureReceiptId`, `transferManifestReceiptId`, `savedSessionEnvelopeId`, `restoreKeyEnvelopeId` |
| `install-current-auth` | `credentialBindingHash`, `credentialAuthorizationRevision`, `credentialCapsuleSha256`, `credentialCapsuleByteLength` (1..262144) |
| `start-restored` | `savedSessionIdHash`, `applicationRuntimeSha256`, `runnerClaimHash` |

Chunk index/count/size/hash must match the immutable committed bounded transfer manifest; total encoded transfer <=64 MiB. No archive path is accepted here. Restore requires complete exact coverage, the frozen BackupBinding and saved ACP identity, never a new session/prompt. The auth capsule is a separate exact-size/hash-bounded private payload: no backend/admin/provider control key and no arbitrary location. Its encryption/transport format is NOT defined or implemented by this proposal; install-current-auth remains unavailable until jointly defined. Start requires current credentials, pinned runtime, same-session load and ordered durable event acknowledgment; this DTO is not evidence those stages exist.

## Canonical bytes: no circular or nonce-dependent intent hash

Preserve the frozen requestHash rule, rather than introducing a second envelope request hash:

1. Strictly parse the entire request with the existing duplicate-rejecting I-JSON parser before any object/schema projection.
2. `businessBody` is EXACT `{ attemptReceiptId, expectedStageReceiptId, runtimeSha256, backupBindingHash, body }`. It excludes the ENTIRE assertion, including pin, nonce, times, signature and requestHash.
3. `requestHash = SHA256(executionSignedBytes({ domain: "ploy-execution:execution-control-request:v2", action: assertion.action, authorityClass: "execution", businessBody }))`, lower-case hex.
4. The UTF-8 hash preimage is that FLAT RFC8785/JCS object, exactly as frozen design line 506 requires. Do NOT use `executionCanonicalHash` here: its generic `{domain,value}` wrapper produces different bytes and is not this wire. Source authority-codec and Ploy executionSignedBytes must produce byte-identical output. `controlRequestHash` used by the stage intent and Root snapshot is this SAME `requestHash`; no separate invented digest.
5. Sign RFC8785/JCS bytes of the FULL exact assertion excluding ONLY `signature`. Every signed assertion binds its business body through requestHash, and its exact actor/pin/revisions/idempotency/nonce/time/class/purpose/audience directly. Do not hash the full assertion into its own requestHash.

A fresh nonce/time/signature does not change the semantic stage intent hash. A changed strict body does. Identical body hashes in different allocation scopes are not cross-scope authority: the signature binds the exact scope, and the journal is keyed by the exact allocation/attempt/epoch/boot.

## Receiver ordering and CAS boundary

1. Independently read CURRENT enrolled public trust and verify class/purpose/audience, signature, exact body hash, actor/assigned subject/controller/evidence, absolute deadline and signed pin against actual persisted Ploy allocation/attempt/issuer/owner/repository/credential/policy state. Caller pin metadata is not a grant.
2. Hold the existing actual allocation lock and preserve the existing after-await lock/deadline checks. Require exact expected stage receipt and allowed fixed stage transition. Persist a semantic stage intent before any privileged effect; transactionally consume nonce/idempotency in that exact scope. COMMIT AND RELEASE the claim allocation lock before invoking PrivateExecutionRootPlatform: its current-state read and snapshot service each acquire their own lock, and the actual store explicitly rejects nested locks. Do not weaken that guard or hold the receiver claim lock across those calls. No nonce table or claim implementation is asserted here.
3. IMPORTANT: inserting intent increments the attempt CAS. The signed pin fences the PRE-claim state. After successful durable claim and lock release, independently REACQUIRE and re-read the exact current post-claim CAS/intent. Derive the Root-only execution pin from that ACTUAL persisted row only if its CAS/intent still exactly matches the claim receipt; never mutate the signed assertion or fabricate a client CAS successor. All immutable subject/policy/credential/controller pins must still equal the signed assertion. Recheck exact intent hash/idempotency and that this is the only newly claimed stage before using the derived CAS. This sequencing is required because the existing snapshot service requires a durable intent whose requestHash equals controlRequestHash.
4. Request independent current Source authorization and the existing signed platform snapshot for that derived Root pin and the SAME semantic request hash. Root's whole request-start 250ms wall/monotonic budget remains independent and cannot be renewed by the 30s outer envelope. Validate at queue/stream/per-effect use sites, after awaits and before effects/publication.
5. Unknown/in-flight intent never replays. An exact committed receipt may be returned only after CURRENT read authorization and exact scope/hash/idempotency matching, without repeating an effect. Lost acknowledgment, cancellation, timeout or late response is unknown, not permission to create another attempt or issue another command.

## Golden proposal and missing implementations

Use deterministic SYNTHETIC actor/issuer/key seeds from existing protocol fixtures, not enrolled/live material. Golden JSON must include the complete strict request, business JCS UTF-8/base64, requestHash, unsigned assertion JCS UTF-8/base64, synthetic SPKI and signature. Verify independently in Source and Ploy. Positive vectors: all five bodies, non-ASCII JCS ordering, microsecond-independent integer deadlines, and identical semantic hash across two nonce/time headers. Negative vectors: changed action/body/scope/pin/CAS/boot/epoch/credential/controller/revision; cross-class/domain/purpose/audience/role substitution; duplicate/unknown keys and unsafe integers; expired/future/over-30s/deadline-overrun; signature/key mismatch; stale CAS before claim; nonce/idempotency replay; durable unknown; post-claim CAS provenance; queued/blocked-loop/decode expiry and Root 250ms use sites. Golden bytes are NOT generated or frozen by this proposal.

Still absent: Source-to-Ploy authoritative read/pin exchange (Source must not invent Ploy CAS/revocation/controller revisions), authenticated fixed-command sender/receiver, strict DTO/goldens, nonce receipt persistence, Root guest command/channel, transfer manifest/chunk commitments, auth capsule format, same-session start/publication and confirmed storage erasure. Existing `PrivateExecutionRootPlatform` is only a bounded platform-side snapshot/current-trust adapter, explicitly unmounted. All native/hosted/public/runtime capabilities remain false. No endpoint, deployment, VM/provider operation or feature activation is authorized.
