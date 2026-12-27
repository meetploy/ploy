# Project sandbox operator commands

These commands are for a **Ploy platform user who is the current organization owner/admin**. They are not a Phantom task API, native public-user token API, or worker binding. Existing member-facing sandbox endpoints remain unchanged. No image, capability, environment or template override is accepted by this operator surface. The only launch option is the machine size of `launch` and `resume` ([below](#machine-sizes)).

All setup and inspection goes through `ploy api project sandbox`. The platform API resolves the current organization/project/binding and pins the external sandbox ID from the route. Every non-list command requires both exact confirmations. Platform build IDs beginning `ploy-build:` are rejected. Destroy also requires `DELETE` and permanently deletes this sandbox and its disk.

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
