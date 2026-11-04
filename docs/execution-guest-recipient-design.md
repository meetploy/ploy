# Root-scoped transport provisioning proposal

The unmounted `ExecutionGuestRecipient` kernel implements the local recipient/key-install portion below. Its six opt-in Linux tests exercise real Root PID/start/helper checks, exclusive Root-only files, UID 10001/10002 read denial, copied-grant/public-reseal rejection, shorter grant expiry during secret fsync, unknown-I/O quarantine, one key per boot, original monotonic observation lifetime and wall-clock rollback. Run `RUN_EXECUTION_GUEST_KERNEL_TESTS=1 pnpm exec vitest run apps/sandbox/src/execution-guest-recipient.spec.ts --no-file-parallelism` after building the workspace dependencies.

The original short-grant test failed before the fix: a grant expiring during secret fsync still returned `committed` because only the 30-second observation window was rechecked. Provisioning now captures the original minimum signed evidence/grant expiry before verification and retains that same wall/monotonic deadline through decryption, both file/directory fsync pairs and receipt completion.

This kernel consumes an allocation-time pinned public trust snapshot; it does **not** establish current public enrollment, a trusted provider observation, a host-owned ticket/provisioning producer, a transport route or recovery-ready receipts. The tests use synthetic host-only Ed25519 keys and an ephemeral guest X25519 key; no platform signer enters the guest. No controller recipe, operator pin, deployment, hosted capability or production configuration changes. Existing execution assertions, resource snapshots, four signing roles and flat business hashes stay unchanged.

## Fixed ownership

- Root generates one X25519 recipient key pair in its own process memory at allocation-time controller boot. It is a transport-decryption key, not a platform/provider/administrator/signing key; the private key is never exported, persisted, staged, inherited, logged or put in argv/environment. Restart loses it; an old registration cannot adopt a replacement.
- The platform reads the public key through the actual trusted provider handle and fixed allowlisted Root helper, with a fresh challenge and actual Root PID/start/helper/assignment checks. Ordinary customer SDK paths and worker credentials cannot perform this observation or provision a key.
- The server owns ticket generation, exact registered-context verification, encryption and a hash-only RAM ticket registry. A ticket permits scoped metadata transport only. It cannot mint/adopt a dispatch handle, execution claim, permission, model credential or last-good proof.

## Exact new metadata shapes

All objects are strict, data-only JSON. IDs and counters use existing bounded execution primitives. Byte strings are canonical unpadded base64url. SPKI is canonical DER for **X25519 only**, re-exported byte-identically; reject Ed25519, RSA, JWK aliases, noncanonical DER and low-order/invalid key agreement.

`RootBootTarget = { organizationId, projectId, allocationId, attemptId, epoch, bootId, physicalSandboxId, assignedScopeHash, platformControllerSha256, rootBootId, controllerInstanceId, originalExecutionExpiresAt }`.

This is the complete immutable assignment/Root tuple, not an action-specific stage/CAS pin. Fresh per-use Source/Ploy state and signatures remain separately mandatory.

`RootRecipientObservation = { version:1, authorityClass:"root-recipient-observation", challenge, target:RootBootTarget, rootProcess:{pid,startTicks}, recipient:{algorithm:"X25519",publicKeySpki,publicKeySha256,provisionId}, observedAt }`.

`provisionId` is created once by Root with the RAM key. The unsigned observation is not authority. The platform must verify actual provider-handle ownership and actual Root facts; it may not accept a caller/worker report as observation.

`PlatformRootRecipientEvidence = { version:1, authorityClass:"platform-root-recipient-evidence", purpose:"execution-root-transport", audience:"ploy:root-transport:<backendDeploymentId>:v1", platformIssuerId,keyId,keyRevision,registryRevision,backendDeploymentId, observation:RootRecipientObservation, observationHash, controllerRegistrationId,registrationRevision,providerObservationReceiptId,issuedAt,expiresAt,signature }`.

Only the enrolled existing `controller-evidence` signer may issue this **new** class, after actual observation and current registration checks. Do not add fields to old ready/resource evidence. Proposed metadata-only provisioning lifetime is at most 30 seconds and the original deadline; this does not relax the 250ms execution-use window. Root verifies the evidence with trusted platform public keys provisioned by the allowlisted allocation-time controller setup, not keys from the envelope or ordinary agent. This trust bootstrap and existing registration-receipt join require explicit joint review before adapter code.

`RootTransportContext = { protocol:"ploy-root-transport:v1",purpose:"root-control-read",target:RootBootTarget,rootProcess:{pid,startTicks},registration:{controllerRegistrationId,registrationRevision,backendDeploymentId},recipientPublicKeySha256,provisionId,operatorOrigin }`.

Root derives the **expected** context from its own immutable assignment/PID/key/provision ID, verified platform recipient evidence/registration, and operator-pinned normalized HTTPS origin. It never takes origin, paths or expected scope from the ciphertext envelope.

`RootTransportEnvelope = { version:1,authorityClass:"root-transport-envelope",context:RootTransportContext,recipientEvidenceHash,algorithm:"X25519-HKDF-SHA256-AES-256-GCM",senderPublicKeySpki,nonce,ciphertext,tag }`.

`recipientEvidenceHash` is SHA256/RFC8785 of `{domain:"ploy-execution:platform-root-recipient-evidence:v1",value:FULL_SIGNED_PlatformRootRecipientEvidence}`. The exact signed evidence and its original window cannot be replaced by a fresh observation attached to an old sealed envelope. Require evidence issuedAt >= observation.observedAt and expiresAt <= min(observation.observedAt + 30000, original deadline). Root starts one original wall/monotonic provisioning budget at the first observation challenge; decrypt and both fsyncs must finish inside it. A later envelope arrival or observation cannot start another budget. Recipient and sender key hashes always hash decoded canonical SPKI DER bytes, never a PEM/JWK/string alias.

Plaintext is exactly 32 random ticket bytes. Nonce is 12 bytes; GCM tag is 16. AAD is RFC8785 bytes of `{domain:"ploy-execution:root-transport-envelope:v1",value:{context,recipientEvidenceHash,senderPublicKeySha256}}`; `observationHash` uses SHA256/RFC8785 domain `ploy-execution:root-recipient-observation:v1`. HKDF info is the fixed 32-byte SHA256 digest of the full AAD (never raw long context); salt is 32 zero bytes. Shared secret, derived-key and plaintext buffers are zeroed on every exit; private KeyObjects are never serialized. Do not use the v2 generic hash helper with an implicit old domain.

## Provisioning sender authentication

Anonymous X25519 sealing proves confidentiality/integrity for a chosen sender key, **not platform sender identity**. Public recipient evidence lets an attacker re-seal a different 32-byte ticket with valid GCM. The pure decrypt primitive is never installation authority.

`PlatformRootTransportProvisionGrant = { version:1,authorityClass:"platform-root-transport-provision",purpose:"execution-root-transport",audience:"ploy:root-transport:<backendDeploymentId>:v1",platformIssuerId,keyId,keyRevision,registryRevision,backendDeploymentId,context:RootTransportContext,recipientEvidenceHash,envelopeHash,issuedAt,expiresAt,signature }`.

`envelopeHash = SHA256(RFC8785({domain:"ploy-execution:root-transport-provision-envelope:v1",value:FULL_EXACT_RootTransportEnvelope}))`, not the AAD hash. The existing current `controller-evidence` host signer must derive it from the actual single live server-issued provisioning intent and full envelope, never a caller-supplied hash. Sign the entire grant excluding only its signature. Require grant issuedAt >= recipient evidence issuedAt; expiry <= evidence expiry, original observation + 30 seconds and original deadline. Root verifies current role/key, its own exact context, original evidence hash and the full envelope hash **before intent creation, key consumption, decryption or any filesystem write**. A copied grant for envelope A plus publicly re-sealed ticket B must deny without consuming a legitimate key or creating a secret file. This is a new strict class; old envelope, ready/resource and flat business schemas remain unchanged.

## Actual installation and failure semantics

1. Verify actual owned Root context, signed recipient evidence, registration, original wall/monotonic lifetime, expected provision ID and exact envelope context before any decrypt or write.
2. Persist and fsync an exclusive Root-private provision intent before consuming the RAM key/decrypting. Any partial or unknown operation permanently quarantines this provision ID. No rekey, reseal, reinstall or replay.
3. Stage only the sealed envelope through Boat's user-readable home staging. No plaintext ticket/config/capability in a staging file, command string, environment, stdout, log or settings/database.
4. Root opens one fixed Root-owned 0600 single-link regular secret file with exclusive/no-follow semantics and fsyncs file and directory. Completion is metadata/hash only; no secret read endpoint.
5. Lost acknowledgements use read-only completed-receipt lookup only after fresh actual Root observation. Missing/partial receipt does not authorize another install. Old controller/Root boot, expired lease, corrupt envelope or unavailable current trust denies and retains the hold.

Private control-only config and later metadata-token renewal need **separate purpose/shape/size-bound envelopes**, not the exact-32-byte transport-ticket class or a generic decrypt oracle. No such additional envelope is implied here.

## Subsequent fixed read transport

Proposed fixed HTTPS paths: `/execution-backends/root-control-use` and `/execution-backends/root-control-trust`; `Authorization: Root-Transport <canonical32Bsecret>` only. Root uses an operator-pinned origin with no redirects. Server hash lookup and actual current Root registration/owner/resource state must match; no worker/customer JWT fallback, wake/create/touch/lease/funding effects or raw ticket persistence/logging.

A one-shot server RAM dispatch handle is minted **only** after the fresh actual claim commit. It binds the immutable original signed assertion, full private business body, actual claim/Root instance and original expiry. Ticket, request IDs, signed historical claims or database rows alone never reconstruct it. Restart, cancellation or unknown results lose it permanently. Root-generated nonce, trust-before, signed Source plan, actual Ploy resource/claim-use proof, trust-after and final Root checks share one wall/monotonic 250ms window and original claim lifetime.

Required closure: actual provider observation/provisioning path; strict current-key/registration joins; canonical key/envelope cross-vectors; UID 10001/10002 secret searches and ciphertext tamper/replay/cross-boot/expiry tests; real same-window read transport and lost-ack holds. No hosted availability claim until those independent and physical gates pass.
