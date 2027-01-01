# Project sandbox operator commands

These commands are for a **Ploy platform user who is the current organization owner/admin**. They are not a native public-user token API or a worker binding. Existing member-facing sandbox endpoints remain unchanged. No image, capability, environment or template override is accepted by this operator surface. The only launch option is the machine size of `launch` and `resume` ([below](#machine-sizes)). [Guards](#guards) make a call fail instead of starting something.

All setup and inspection goes through `ploy api project sandbox`. The platform API resolves the current organization/project/binding and pins the external sandbox ID from the route. Every non-list command requires both exact confirmations. Platform build IDs beginning `ploy-build:` are rejected. Destroy also requires `DELETE`. It ends this sandbox and asks the provider to delete its machine and disk; the answer's `deletion` field says whether the provider took that (see [Refused deletions](#refused-deletions)).

```sh
ploy api project sandbox list PROJECT --org ORG --json
ploy api project sandbox launch PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX --json
ploy api project sandbox info PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX --json
ploy api project sandbox resume PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX --json

# Source/credentials are private HTTP file bodies, never command arguments.
# Use an approved private path and have the approved runtime enforce file ownership/mode.
ploy api project sandbox files-write PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX \
  --path /home/user/private-input.json --stdin --json < ./private-input.json

# Command text MUST contain no credentials. Providers can retain commands even when read from stdin.
printf '%s' 'node /home/user/operator-proof.mjs' | ploy api project sandbox process-start PROJECT SANDBOX \
  --org ORG --confirm PROJECT --sandbox-confirm SANDBOX --process-id STABLE_PROCESS_ID --command-stdin --json

ploy api project sandbox process-get PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX \
  --process-id STABLE_PROCESS_ID --json
ploy api project sandbox process-kill PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX \
  --process-id STABLE_PROCESS_ID --json

# Logs are sensitive and require deliberate opt-in. JSON returns a bounded base64 chunk plus nextOffset.
ploy api project sandbox process-logs PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX \
  --process-id STABLE_PROCESS_ID --reveal-output --offset 0 --max-bytes 65536 --json

ploy api project sandbox exec PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX \
  --command 'node /home/user/check.mjs' --timeout-ms 30000 --json
# Add --reveal-output only when deliberately requesting sensitive stdout/stderr.

ploy api project sandbox stop PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX --json
ploy api project sandbox destroy PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX \
  --confirmation DELETE --json
```

`--command-stdin` reads the **command text**, not the launched process's stdin. Use `files-write --stdin` for confidential process input. File input is bounded to 1 MiB UTF-8; command text to 64 KiB; synchronous exec to 30 seconds. Neither file contents nor command text is returned by the CLI. File writes report path/byte metadata only. Default exec output reports exit status only. Process start/get returns only ID, PID, status, exit code and start time, never the retained command or environment. The CLI independently strips unknown response fields. Logs and exec output are returned only after `--reveal-output`; non-JSON process logs decode the selected chunk to stdout.

Process start requires an explicit stable ID. A timeout/disconnect can leave the outcome uncertain: inspect that same ID rather than choosing a new one or blindly replaying exec. Existing private process claims provide at-most-once start while the same sandbox filesystem survives; they are not a claim of durable execution after loss of that filesystem.

The API module exports `sandboxOperationRoutes` for the `/projects` mount:

- `GET /projects/{projectId}/operator-sandboxes?organizationId=ORG`
- `POST /projects/{projectId}/sandbox-operations/{sandboxId}/{action}` for each action above.

POST bodies always contain `organizationId`, `confirmation` (exact project), and `sandboxConfirmation` (exact external ID). Action-specific fields are strict: `launch` and `resume` have an optional `machineType`; `exec` has command/cwd/timeoutMs/revealOutput; `files-write` has path/content; `process-start` has processId/command/cwd; get/kill have processId; logs have processId/revealOutput=true/offset/maxBytes; destroy additionally has cleanupConfirmation=DELETE. Scope, binding name, other launch options, images, capabilities, environment variables and arbitrary forwarding endpoints cannot be supplied by callers.

The API reuses the existing private `/v1/sandboxes` lifecycle, exec, files/write and process handlers with server-generated scope. `SANDBOX_AUTH_TOKEN` stays on the platform server. A server-created signed project token is the fallback for ordinary operations, and the only credential for a call with `machineType`, so that the service checks the size as it does for a worker. It is never the caller's bearer credential. Read-only process inspection uses trusted `processes/peek`, not a getter that could implicitly resume a machine. Bounded log reads and process peek fail closed if static private authorization is not configured. Upstream failure bodies, commands, file data, provider credentials and logs are not copied into public errors.

Configured project recipe policies continue to select the native template and enforce approved machine/TTL bounds in the existing core resolver. These operator commands do not modify policy, defaults, task admission, provider credentials or isolation attestation, and do not enable product flags. Run deterministic fake-ACP proof rather than billed model inference for the hosted canary. No live operator action was performed while implementing this surface.

## Guards

By default a command that needs the machine starts it: it wakes a stopped sandbox, and makes a new one for an ID that is unknown or destroyed. Each guard is an option that turns one such call into "only if, else do nothing":

| Option                  | On                                                     | Effect                                                                                                                          |
| ----------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `--require-running`     | `exec`, `files-write`, `process-start`, `process-kill` | 409 if the machine does not run. Nothing is started or sent                                                                     |
| `--resume-only`         | `resume`                                               | Goes on with the existing machine in its own size, or fails. Never creates one. Takes no `--machine-type`                       |
| `--confirm-erasure`     | `destroy`                                              | Waits up to 25 s. `"erased": true` appears only if the provider reported this erase as completed; otherwise the command exits 1 |
| `--expected-revision N` | `sandbox-recipe activate`                              | 409 if the project's sandbox policy is not at revision `N`. Compared under the lock that every policy writer takes              |

```sh
ploy api project sandbox guards PROJECT --org ORG --json
ploy api project sandbox exec PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX \
  --command 'true' --require-running --json
ploy api project sandbox-recipe activate PROJECT OPERATION --org ORG --confirm PROJECT --expected-revision 34 --json
```

**Ask `guards` before you rely on one.** It names the guards of the API and of the one sandbox service instance that answered. An API from before guards answers 404, and a sandbox service from before them gives an empty list. During a release instances can differ. A guard is still never dropped: the API refuses an option it does not know, and guarded calls go to paths of the sandbox service (`guarded/…`, `activate-expected`) that an older one does not have. Such a call fails and does nothing.

What guards do not do:

- **They do not reserve a project.** `--expected-revision` notices that somebody changed the policy; it does not keep anybody from starting a sandbox between two of your calls. If a test changes the policy of a project that others use, stop every other start and deployment there first, and keep it that way until the old policy is active again.
- **They do not bring anything back.** Before you activate another recipe, write down the operation ID and revision that are active, somewhere that outlives your script. To go back, activate that operation with the revision you see then. It gets a new, higher revision.
- **A lost answer stays unknown.** Do not repeat the call. Read `sandbox-policy get` or `info`, and compare. A completed erase is reported once and not stored: after a lost or incomplete answer Ploy cannot confirm it later.
- **They do not limit cost.** A machine that runs is paid until its lifetime ends or it is destroyed.

On the Docker provider only `--require-running` works; the others are refused.

## After a new image or lifetime

Activating another recipe image or approving another TTL changes what **new** sandboxes get. A sandbox that already exists goes on, running or stopped, for as long as Boat has its disk: with the image it was made from and in its own size, without its old template, which may be deleted. A call that resumes it may leave the size out or name exactly the one it has. A TTL is still limited by the policy of today. Such a sandbox can only go on, never be made anew: if Boat has no disk left, every command fails and the record stays as it is, until Ploy's retention marks the sandbox destroyed. After that, as after a `destroy`, the same ID starts a new, empty sandbox with the present image. Ploy lets an older sandbox go on only if its record belongs to this organization and project, names an earlier native policy revision of the project, matches the receipt of its own creation, and has an image from one of the project's completed recipe operations. Protected leases do not go on. To cut off older sandboxes, destroy them, or disable the policy, which stops every sandbox of the project from being used.

## Machine sizes

`launch` and `resume` accept `--machine-type small|default|large`; every other action refuses it. The size counts only if the command starts or resumes the machine: a running sandbox keeps its size, and nothing is remembered for the next start. Without it, a project with a recipe gets `small` (but see [older sandboxes](#after-a-new-image-or-lifetime)); for any other project Ploy sends no size and Boat uses its own default.

```sh
ploy api project sandbox resume PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX \
  --machine-type large --json
```

The rules are the same as for `machineType` in a worker, which every organization may use:

- Ploy pays the provider for the machine and does not bill the size yet.
- Ploy has no limit of its own on how many sandboxes an organization runs at once. Boat's limits on running sandboxes and on starts hold for the whole provider account and count machines, whatever their size.
- The provider account must be allowed to use the size. If Boat refuses it, the start fails; no other size is used instead.

## Refused deletions

If the machine provider (Boat) answers that the service's API key may not delete a machine, Ploy stops the machine, records the refusal in the table `sandbox_deletion_refusal` and reports `deletion: "refused"`. The machine and its files still exist. `destroy` is no error in that case: the CLI ends with 0 and writes one line to stderr. The other values are `accepted` (the provider took the deletion, or no longer has the machine; it erases in the background, and Ploy does not record when that ends) and `none` (there was nothing to delete, or a private lease deals with it).

The sandbox service sends each refused deletion again about once an hour, at most 50 per 10 minutes, those that waited longest first. It sends only the deletion of exactly that machine. A machine that a sandbox record still uses is never deleted this way; the service writes a warning instead.

### The alarm: `Sandbox deletions refused for more than a day`

The service writes this error at most once in 24 hours while a refusal is 24 hours old or older. It names the number (`count`), the oldest refusal (`oldestRefusedAt`) and up to 20 machine IDs (`machineIds`). A machine that a sandbox still uses is counted but not listed. Do one of these:

1. **Give the service a key with the scope `sandbox.delete`** (`BOAT_API_KEY`), restart it and wait up to 70 minutes. More than 50 open refusals take 10 minutes longer per further 50. A new key with only `sandbox.delete-own` is **not** enough: it may delete only the machines that this very key created, not the older ones.
2. **Let an owner of the provider account delete the listed machines.** The service notices at its next try that a machine is gone and closes the refusal. Check first with the second query below that no listed machine is in use again since the alarm.

**Before you change to a key of another account, the number of open refusals must be 0.** Another account answers 404 for every machine of the old one. That looks like "no longer there": the service would close every refusal while the machines and their files still exist.

A refusal from before this table existed has no row, and `deletionState()` answers `accepted` for its sandbox. It gets its row the first time the hourly sweep of the sandbox service meets the machine. The sweep knows a machine only by its name, so an unnamed one never gets a row.

Both queries only read:

```sql
-- Open refusals, and since when
SELECT count(*), min(refused_at) FROM sandbox_deletion_refusal WHERE resolved_at IS NULL;

-- All open machines (the alarm names at most 20), and whether a sandbox uses one of them
SELECT r.handle, r.refused_at, r.last_tried_at, EXISTS (
	SELECT 1 FROM sandbox s WHERE s.container_id = r.handle AND s.status <> 'destroyed'
) AS in_use
FROM sandbox_deletion_refusal r WHERE r.resolved_at IS NULL ORDER BY r.refused_at;
```

Machine IDs belong to the provider account. Do not paste them into public issues or pull requests.
