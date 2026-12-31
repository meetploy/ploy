# Project-owned native Boat recipes

## Provider contract and limits

The installed `@boatdev/sdk` version is **1.5.0**. Its actual supported path is:

1. `BoatApi.create({idempotencyKey, org, createSandboxRequest: {noEnv: true, snapshots: true, setupScript, type, ttlSeconds}})`.
2. Upload approved artifacts through `writeFile` (`encoding: "base64"`, paths inside `/home/user`). The artifact bytes are never placed in shell arguments or hosted at a public URL.
3. Observe `get().sandbox.setupStatus === "done"` and `holdsCreatorLogins === false`. Machine readiness alone does not mean setup succeeded.
4. `saveNamedSnapshot({namedSnapshotSaveRequest: {sandboxId, name}})`, then poll `getNamedSnapshot({name})` for `status: "ready"` and a real `snapshotId` from the expected source sandbox.
5. Launch with `createSandboxRequest.from = name`. Boat accepts a **name**, not an immutable snapshot-ID precondition.

There is **no OCI import, Dockerfile build, or custom base-image operation** in this SDK's create/snapshot API. Copying files from an image into a stock machine would not make that machine the image. These recipes therefore use `provider: "boat"`, `sourceKind: "boat-setup"`, `image: null`, a digest of the exact approved setup script, and an independently recorded snapshot pin. They are not OCI provenance.

Named snapshots are account-owned, independent of the builder's subsequent life, and do not expire. Saving an existing name **replaces** its artifact. Boat's `org` selects a billing wallet; it does not enforce Ploy project ownership. Ploy enforces organization/project/operation scope, allocates a unique `ploy-project-<recipe hash>` name, never resaves another source's name, and does not read or change `BOAT_TEMPLATE` or global template configuration.

The provider offers no atomic `create from name if snapshotId equals X` API. Checks before and after create/resume detect ordinary drift, but are not cryptographic or race-free provenance against a Boat account administrator who can replace names. Provider-side immutable-ID creation would be required for that stronger guarantee.

Official references, checked against the installed SDK:

- https://docs.boat.dev/api/reference/sandboxes/create-sandbox.md
- https://docs.boat.dev/platform-guide/templates-and-sizing.md
- https://docs.boat.dev/snapshots/templates.md
- https://docs.boat.dev/snapshots/whats-saved.md
- https://docs.boat.dev/machines.md
- https://docs.boat.dev/machines/tools.md

## Approval and durable operation

All setup goes through the Ploy CLI and authenticated platform API. Neither callers nor workers receive the Boat account key. Public API routes require the current project's organization owner/admin, exact organization scope, and project-ID confirmation for each mutation. The private service separately requires the configured `SANDBOX_AUTH_TOKEN` with constant-time comparison. Customer sandbox tokens cannot authorize recipe operations.

The private service is the only component that uses the Boat SDK. It stores `sandbox_recipe_operation` before creating anything. Stable organization/project/idempotency-key reuse returns the same operation; changing source, artifacts, manifest, or scope under that key is rejected. Recipe identity is canonical across PostgreSQL JSONB key ordering. Only one unfinished recipe is admitted per project.

Each explicit advance holds a 60-second database lease, performs at most one bounded provider phase with a shared 20-second request budget, and persists the result with a lease-owner compare-and-swap. There is no detached in-process promise masquerading as a durable job. The CLI's `--wait` repeatedly advances the same operation; GET status is read-only. If the CLI disconnects, another authorized invocation can continue it.

A lost create response is retried with the same persisted Boat `Idempotency-Key` and identical body, following the SDK's same-body retry contract. Ploy's local provisioning deadline is 10 minutes; this is not a claim about provider key-retention duration. Beyond that deadline, an unknown outcome requires explicit reconciliation rather than automatic dispatch with a new key. A lost snapshot-save response is reconciled by reading the unique name and matching `sourceSandboxId` before another save. Provider error bodies, setup stdout/stderr, script bytes, artifact content, and wallet configuration are never included in status responses or application error logs. Only metadata error codes are persisted.

Artifact limits are 2 MiB each, 4 artifacts / 4 MiB total. Source setup is at most 32 KiB. Content is confidential application code, **not a mechanism for uploading environment variables, registry credentials, provider keys, or user logins**. The wrapper verifies SHA-256 of each uploaded file before invoking the approved script. The approved script receives `PLOY_RECIPE_ARTIFACT_DIR=/home/user/.ploy-recipe-artifacts`; it must install and verify its software, then return a nonzero exit status on any failed check. Artifact staging is removed after successful setup.

Each operation creates only a `small` stock machine with `noEnv`, snapshots enabled, and a 600-second TTL. Fresh activation records `executionLimits: {machineType: "small", ttlSeconds: 600}` in policy provenance and returns those bounds explicitly in its DTO. The approved TTL is a per-project setting (see [Approved TTL per project](#approved-ttl-per-project)); reactivating another recipe keeps a valid stored value. Every policy-managed create/resume receives explicit machine type and TTL from the resolver, never a global/default 24-hour TTL. Missing or invalid approved bounds fail closed until explicit reactivation. Callers cannot request a longer TTL; a positive integer caller TTL may only shorten the approved bound. The `machineType: "small"` in `executionLimits` and the `small` in the policy-generation key are what a launch gets that asks for no size. A call may name `small`, `default` or `large` for its own create or resume; `xlarge` stays refused. Limit changes participate in activation idempotency, policy revision, and the sandbox policy-generation key, so an old unbounded handle cannot be silently reused. If a native resume cannot fit the requested machine size (`small` without one), it fails while preserving the existing disk and handle; it never retries without an explicit type or silently resumes a larger machine. Legacy unconfigured launches and Docker/global defaults are unchanged. The complete provisioning operation has a 10-minute deadline. These are machine-time bounds, not a guaranteed total dollar cap: named snapshot retention is billed separately and does not expire. The installed SDK does not report a stock image digest, CPU architecture, or Ubuntu release identity. An approved setup/proof script must discover and record architecture, OS release, and observed software versions rather than assume them.

## Approved TTL per project

The approved TTL defaults to 600 s. Existing policies keep 600 s; nothing is migrated. An organization owner/admin can change it for one project's active native policy:

```sh
ploy api project sandbox-policy set-ttl PROJECT_ID \
  --ttl-seconds 1800 --confirm PROJECT_ID --json
```

This calls `PUT /projects/{projectId}/sandbox-policy/execution-limits` with `{ttlSeconds, confirmation}`. The API, which uses the same owner/admin check as the rest of `sandbox-policy`, accepts integers from 1 to 10800 and refuses missing, Docker, disabled or invalid-bound policies. `ploy api project sandbox-policy get` returns the current `executionLimits`. The upper bound is 10800 s (3 h). Private protected-file profiles do not follow it: they keep their own one-hour ceiling (`PRIVATE_PROFILE_MAX_TTL_SECONDS`), and a project whose approved TTL is above 3600 s cannot reserve a new private execution lease (`PROTECTION_UNAVAILABLE`) until an owner/admin lowers it.

The approved value is a ceiling, not a default: a launch, resume or wake that names no TTL gets 600 s, or the approved value if that is lower. A caller that wants more time must ask for it, up to the approved value; a request above it is refused. A change increments the policy revision and is part of the sandbox policy-generation key. A sandbox from an earlier generation goes on under its own key, and each resume of it is limited by the present value ([details](sandbox-operations.md#after-a-new-image-or-lifetime)). Recipe reactivation keeps a valid stored TTL and resets missing or invalid bounds to 600 s. Docker policy selection clears native provenance, including this value.

## Failure receipts and cleanup

Newly observed setup failures retain an immutable, operation/source-bound `primaryFailure` metadata receipt: version, code, setup phase, observation time, provider state and setup status. Cleanup preserves this original failure; `cleanupErrorCode` reports a separate cleanup problem and clears after successful cleanup. The existing `machineCleanup` field still requires an authoritative deletion-operation completion or absence response.

The installed SDK exposes provider exit detail only as an unstructured `setupError` string. Ploy never infers a **provider exit** from arbitrary exception wording or stderr: the receipt's provider `exitCode` remains `null`. No script, raw output, credentials or caller-supplied proof is copied into the receipt. These diagnostics are not root/UID, authentication, software-inventory or isolation attestation.

A separately reviewed producer can provide an optional `guestReported` projection, explicitly labeled `kind: "guest-reported"`. The current `phantom-native-setup-v1` registry pins the exact entry wrapper, uploaded body, runtime manifest, runtime and CLI-version artifacts in `packages/shared/src/native-setup-diagnostics.ts`; other producer/source versions remain unknown. Existing recipe byte/hash verification must complete first. Capture also requires the same retained operation ID, uploaded sandbox ID matching the failed SDK response, setup phase and terminal `setupStatus: "failed"`.

Only one complete final canonical ASCII `PHANTOM_NATIVE_SETUP_DIAG_V1` frame under 256 bytes is accepted from at most 8 KiB of untrusted detail in memory. Its four fields are exactly `version`, a fixed phase enum, integer exit `0..255`, and `sourceSha256` matching the **uploaded body**, not the entry wrapper. Extras, duplicate frames/keys, escaped/noncanonical spellings, unknown tuples, stale status, missing correlation or truncated/oversized data produce `guestReported: null`. No raw tail is persisted, logged or returned. Guest `complete/0` does not override a failed SDK result, mark cleanup successful, create a snapshot, or establish any security/identity proof. Legacy operations lacking retained operation correlation remain unknown; no deleted builder is queried to fill missing evidence.

Older operations without a retained receipt return `primaryFailure: null`; upgrading cannot reconstruct an already-deleted builder's cause. A failed or uncertain receipt save is not acknowledged as persisted and never automatically replays a provider operation. Inspect and reconcile the same scoped operation instead of creating another machine to obtain diagnostics.

## CLI workflow

Use placeholders below only after approving the actual script digest and exact project/organization. The source must be secret-free. The JSON version manifest is an object of exact approved tool versions.

```sh
ploy api project sandbox-recipe prepare PROJECT_ID \
  --org ORGANIZATION_ID --confirm PROJECT_ID \
  --setup ./approved-setup.sh --source-digest sha256:APPROVED_SCRIPT_SHA256 \
  --artifact runtime.mjs=./runtime.mjs --runtime-bundle runtime.mjs \
  --cli-versions ./approved-cli-versions.json \
  --idempotency-key STABLE_OPERATION_KEY --json

ploy api project sandbox-recipe advance PROJECT_ID OPERATION_ID \
  --org ORGANIZATION_ID --confirm PROJECT_ID --wait --json

ploy api project sandbox-recipe status PROJECT_ID OPERATION_ID \
  --org ORGANIZATION_ID --json

ploy api project sandbox-recipe activate PROJECT_ID OPERATION_ID \
  --org ORGANIZATION_ID --confirm PROJECT_ID --json

ploy api project sandbox-recipe cleanup PROJECT_ID OPERATION_ID \
  --org ORGANIZATION_ID --confirm PROJECT_ID \
  --cleanup-confirmation DELETE --wait --json
```

Prepare persists approval only; advance creates the billable machine. Activation reads the actual current provider snapshot and selects only a completed platform-owned operation. It shares the `sandbox-policy:<projectId>` advisory lock with Docker selection and disable operations, is idempotent for an unchanged active policy, and increments policy revision on an explicit selection change or reactivation. Selection stores native provenance, a null OCI image, and the compatibility profile `isolated`. It does **not** enable task admission or assert verified isolation.

Cleanup deletes only the recorded builder sandbox, follows its deletion operation, and retains the independent approved named snapshot. A builder whose create response has not yet been reconciled cannot be silently declared deleted. Cleanup of an unfinished recipe cancels further advances. There is no automatic deletion of project templates or another operation's machine. Deleting the project cleans up its operations, see [Deleting a project](#deleting-a-project).

`activate --expected-revision N` activates only if the project's policy is still at revision `N`. It does not reserve the project; see [Guards](sandbox-operations.md#guards) for that and for the way back.

Public operations live under `/projects/{projectId}/sandbox-recipes`, with `/{operationId}` status and `/{operationId}/{advance|activate|cleanup}` POST operations. Private equivalents are mounted at `/v1/recipes` and are unreachable through customer worker bindings. Request inputs never accept a snapshot ID, arbitrary capabilities, user-supplied provenance, or an assertion that hardening passed.

## Deleting a project

`sandbox_recipe_operation` refuses the deletion of its project (`ON DELETE RESTRICT`), because it is the only link between Ploy and the builder machine and named snapshot at the provider. So a deleted project is removed in this order:

1. No operation can be prepared, advanced or cleaned up by request once the project or its organization is deleted.
2. The sandbox service, the only component with provider access, settles the operations of deleted projects every minute. It skips an operation whose lease is still held. It repeats a create whose answer was lost under the same idempotency key, only before the 10-minute deadline, to learn the machine's id. It deletes the builder machine and follows the deletion until the provider confirms it.
3. It deletes the operation. In the same transaction it writes a row to `sandbox_recipe_leftover` if anything may remain at the provider.
4. The builder then deletes the project row.

The named snapshot is **not** deleted. Its name can also be configured outside this database (`BOAT_TEMPLATE`, `BUILD_SANDBOX_TEMPLATE`, another installation on the same provider account), so Ploy cannot prove that nothing launches from it.

`sandbox_recipe_leftover` has no foreign keys and outlives the project. It contains ids and names only, never recipe source or artifacts:

| Column               | Meaning                                                                                                                                                                                                          |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `template_name`      | Named snapshot of the operation. `template_status` is `kept` when it exists, `unverified` when nobody could check, `none` when there is none.                                                                    |
| `builder_sandbox_id` | Builder machine. `builder_status` is `none` when it is gone or never existed, `unverified` when its deletion was not confirmed. The id is null when the answer to its create request was lost past the deadline. |
| `provider_org`       | Billing organization the resources were created under.                                                                                                                                                           |
| `operation_id`       | The create request used the idempotency key `ploy-recipe-<operation_id>`, at or after `operation_created_at`.                                                                                                    |

An operator can list what is left, remove it at the provider, and then delete the row:

```sql
SELECT * FROM sandbox_recipe_leftover
WHERE template_status <> 'none' OR builder_status <> 'none'
ORDER BY created_at;
```

An unverified builder had a 600-second TTL. The provider archives a machine when its TTL ends, which stops it but does not prove that its disk is gone.

Deletion does not depend on the provider. Without the Boat provider the operations are released at once from their stored state, with the same record. If the sandbox service settles nothing for 24 hours (background sweeps disabled, provider permanently failing), the builder releases them the same way. Neither takes an operation away from a worker that holds its lease.

## Provenance is not isolation attestation

Results distinguish **approved** runtime bundle digest and CLI version manifest from measured runtime behavior. Upload bytes and setup source are digest-verified; the source machine, ready snapshot ID, operation, project and organization are bound in persisted provenance. `verifiedIsolation` / `verifiedImageIsolation` remain false. An approved manifest alone is not evidence of installed versions or process isolation.

`BoatRuntime.launch` refuses the Docker `minimal-supervisor` and `task-supervisor` profiles and digest-pinned OCI execution rather than silently ignoring them, including on reuse. A native policy resolves only through its matching completed operation and snapshot pin; disabled policies, ownership changes, policy generations that are not provably earlier ones of the same project, and caller recipe overrides fail closed. Ordinary native selection keeps the agent-task admission feature disabled until separate actual hosted proof exists.

Before enabling a task supervisor, the owning integration must demonstrate on the actual provider: trusted/root-owned runtime and journal, a dropped unprivileged agent UID without inherited root capabilities, permitted supervisor operations, denied agent journal/control-file writes, denied upward signaling/UID escalation, deterministic fake-ACP completion/cancellation/recovery, and observed OS/architecture/tool inventory. No arbitrary `capAdd`, Docker daemon, private registry account credentials, or claimed image identity substitutes for those checks.

This implementation was verified with deterministic fake-provider tests and local package builds. It has not created a remote machine, applied migrations to production, changed deployment configuration, changed global templates, or performed hosted isolation proof. Deployment and the bounded new-resource experiment remain separately authorized operations through the Ploy CLI.
