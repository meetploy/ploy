# Explicit workspace recovery V3: pure candidate

Status: **unexported pure derivation only**. No actual Source commit, Ploy allocation/journal, Root guard, effect or availability is changed. Existing V2 derivation/schema/domain and public vector bytes remain unchanged. The actual Source capture-binding regression remains unresolved until the new producer and guards are integrated and independently proved.

The discovered gap is concrete: V2 initial `subject.contentHash` is the legacy create-request fingerprint, and V2 recovery inherits it. An actual backup may contain a different edited workspace digest. Substituting that capture digest into a caller assertion cannot repair the actual attempt binding, and the existing frozen restore body must reject that mismatch. Parent-content commitment, legacy request fingerprint and captured workspace content are distinct values.

`execution-workspace-admission.ts` defines a NEW strict `ExecutionWorkspaceRecoveryAdmissionDescriptor` with `schemaVersion:3`, the exact existing V2 recovery fields, and explicit lower-case SHA-256 `workspaceContentHash`. Its nested initial descriptor remains EXACT V2. All old actor/epoch/boot/predecessor/funding refinements still apply. V2 parsers continue to reject this new descriptor rather than silently widening their existing wire.

`deriveWorkspaceRecoveryExecutionAdmission` preserves the original allocation, immutable parent, original deadline and initial legacy fingerprint. Only the new recovery subject's `contentHash` becomes the explicit capture digest. Its new reservation commitment is SHA-256 of JCS `{domain:"ploy-execution:workspace-recovery-reservation-intent:v3",value:{allocationId,parentContentHash,parentContentRevision,resumeRecordId,storedLegacyResumeRequestHash,committedRecoveryReceiptId,proposed,predecessor,funding,backupBindingHash,savedSessionIdHash,workspaceContentHash}}`. The existing generic V2 canonical-hash helper and old V2 domain are not reinterpreted.

## Required integration gates, not supplied here

- Source derives the descriptor ONLY from its own immutable backup/recovery receipt and actual archive bytes, never a caller digest or read-time cache miss.
- New Ploy recovery admission requires this V3 descriptor plus the existing fresh signed recovery-admission proof; the FULL derived subject must byte-match that proof. A V2 subject cannot be converted even when capture and legacy hashes happen to coincide, because the reservation domain/commitment differ.
- An optional immutable `journal.recoveryAdmissionV3` is proposed for legacy readability but REQUIRED at NEW effect-capable recovery-attempt birth, in the SAME actual reservation CAS. No backfill or appending to an existing old attempt. New recovery effects/current Root use must reject absent provenance. No journal field or production gate is added by this pure module.
- Old V2 rows remain readable historical metadata, never permission for new effects. Existing initial behavior and frozen Root ExecutionAssertion/proof/business schemas remain unchanged. No new action, key role, database migration or deadline renewal.

## Deterministic verification

Seventeen new cases cover three distinct hashes, exact V3 preimage, changed capture preserving parent/allocation, old public V2 vectors, coincident-hash V2 non-conversion, strict missing/unknown fields, original funding/predecessor refinements and duplicate/getter rejection. Two independent Source/Ploy vector cases cross-check the entire derived object and JCS, including unchanged legacy results; seven original V2 cases also pass. These are public synthetic descriptors, not actual Source receipts or Root authorization.

Generate with `pnpm exec tsx --tsconfig packages/sandbox-core/tsconfig.json scripts/generate-execution-workspace-admission-vectors.mts`. The Source-produced vector is imported independently and only formatted locally; do not regenerate it with Ploy code.
