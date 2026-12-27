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

## Machine sizes

`launch` and `resume` accept `--machine-type small|default|large`; every other action refuses it. The size counts only if the command starts or resumes the machine: a running sandbox keeps its size, and nothing is remembered for the next start. Without it, a project with a recipe gets `small`; for any other project Ploy sends no size and Boat uses its own default.

```sh
ploy api project sandbox resume PROJECT SANDBOX --org ORG --confirm PROJECT --sandbox-confirm SANDBOX \
  --machine-type large --json
```

Ploy pays the provider for the size and does not bill it, so sizes above `small` are off for every organization until a **Ploy platform admin** (`ADMIN_FULL_ACCESS_EMAILS`) allows one. The list is the `system_setting` row `sandbox_machine_type_organizations`. The sandbox service reads it on every start and resume, so a change needs no release:

```sh
ploy api org sandbox-sizes allow ORG --confirm ORG
ploy api org sandbox-sizes list
ploy api org sandbox-sizes remove ORG --confirm ORG
```

The service checks the organization that owns the project, from the signed project token, never one the caller names. The rule is the same for workers and for these commands:

- An organization that is not on the list gets HTTP 403 `machine_type_not_allowed` for `default` and `large`, before anything is started or written. The check does not apply to builds.
- `capabilities.launchMachineType` is `true` in the workers of an allowed organization and absent in all others. A loaded worker asks again about once a minute.
- After `remove`, running machines go on and stay usable. A stopped bigger sandbox keeps its files: resuming it with its size is refused, resuming it without a size follows the rule above. Without a recipe Boat then keeps the size the sandbox had.
- The provider account must be allowed to use the size too. If Boat refuses it, the start fails; no other size is used instead.

`--command-stdin` reads the **command text**, not the launched process's stdin. Use `files-write --stdin` for confidential process input. File input is bounded to 1 MiB UTF-8; command text to 64 KiB; synchronous exec to 30 seconds. Neither file contents nor command text is returned by the CLI. File writes report path/byte metadata only. Default exec output reports exit status only. Process start/get returns only ID, PID, status, exit code and start time, never the retained command or environment. The CLI independently strips unknown response fields. Logs and exec output are returned only after `--reveal-output`; non-JSON process logs decode the selected chunk to stdout.

Process start requires an explicit stable ID. A timeout/disconnect can leave the outcome uncertain: inspect that same ID rather than choosing a new one or blindly replaying exec. Existing private process claims provide at-most-once start while the same sandbox filesystem survives; they are not a claim of durable execution after loss of that filesystem.

The API module exports `sandboxOperationRoutes` for the `/projects` mount:

- `GET /projects/{projectId}/operator-sandboxes?organizationId=ORG`
- `POST /projects/{projectId}/sandbox-operations/{sandboxId}/{action}` for each action above.

POST bodies always contain `organizationId`, `confirmation` (exact project), and `sandboxConfirmation` (exact external ID). Action-specific fields are strict: `launch` and `resume` have an optional `machineType`; `exec` has command/cwd/timeoutMs/revealOutput; `files-write` has path/content; `process-start` has processId/command/cwd; get/kill have processId; logs have processId/revealOutput=true/offset/maxBytes; destroy additionally has cleanupConfirmation=DELETE. Scope, binding name, other launch options, images, capabilities, environment variables and arbitrary forwarding endpoints cannot be supplied by callers.

The API reuses the existing private `/v1/sandboxes` lifecycle, exec, files/write and process handlers with server-generated scope. `SANDBOX_AUTH_TOKEN` stays on the platform server. A server-created signed project token is the fallback for ordinary operations, and the only credential for a call with `machineType`, so that the service checks the size as it does for a worker. It is never the caller's bearer credential. Read-only process inspection uses trusted `processes/peek`, not a getter that could implicitly resume a machine. Bounded log reads and process peek fail closed if static private authorization is not configured. Upstream failure bodies, commands, file data, provider credentials and logs are not copied into public errors.

Configured project recipe policies continue to select the native template and enforce approved machine/TTL bounds in the existing core resolver. These operator commands do not modify policy, defaults, task admission, provider credentials or isolation attestation, and do not enable product flags. Run deterministic fake-ACP proof rather than billed model inference for the hosted canary. No live operator action was performed while implementing this surface.
