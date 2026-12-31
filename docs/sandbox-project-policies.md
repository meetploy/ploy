# Operator-approved sandbox images

`SANDBOX_PROJECT_POLICIES` is an optional sandbox-control-plane configuration, not a worker environment variable or `ploy.yaml` feature. It selects an operator-approved, digest-pinned Docker image for an existing authenticated project/organization scope:

```json
{
  "staging-project-id": {
    "organizationId": "staging-organization-id",
    "image": "ghcr.io/example/hardened-runtime@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
}
```

Replace the illustrative digest with the immutable digest of the image you have built and independently verified. The sandbox service must be able to pull it. No registry credentials belong in the worker/task. At most 100 policies and 65,536 configuration characters are accepted; image references must carry a lowercase 64-hex SHA-256 digest. Unknown policy fields and mutable tags are rejected.

## Enforcement and boundaries

- The signed sandbox token pins the project/organization. A worker-supplied `bindingName` or requested image cannot select another policy. Existing tokens are project-scoped, **not binding-scoped**; this facility intentionally does not pretend otherwise.
- `SandboxManager` resolves operator policy before creating, resuming or reusing a sandbox. Existing sandboxes using a different image are rejected, not silently reused or destroyed. Start with a **new dedicated project and new sandbox ids**. Changing a policy is not a migration of running work.
- Approved Docker-image policies fail closed on non-Docker providers. A call that a policy refuses (a disabled policy refuses every call that starts a sandbox) gets a 409 with code `sandbox_project_policy` and the reason. They do not change a shared service's provider, default image or unconfigured projects.
- Reserved `ploy-build:*` sandboxes retain the platform build recipe. Signed customer workers cannot use this prefix; image policy is not a bypass of deployment-build isolation.
- Policy-managed customer sandboxes do not receive automatic project-wide AI tokens at launch or during periodic refresh. Their trusted service must obtain [delegated task credentials](../apps/docs/content/ai/delegation.mdx). Never pass its master project token into task code.
- An approved image selects code to run; it does **not** attest that image contents are safe or that privilege separation inside it works. An application must independently verify its supervisor/user separation before reporting image isolation as verified.
- Do not apply this policy to already running task sandboxes that previously received broad credentials and assume those credentials disappeared. Reconcile/revoke that state explicitly and use fresh staging resources. Deleting a volume or recreating an uncertain task is not an automatic retry.

## Dedicated local/staging service

Build from the Ploy repository root (no production configuration is changed):

```bash
pnpm exec turbo run build --filter=./apps/sandbox --cache=local:rw
```

Provision a **separate** local/staging Ploy database/project and apply the repository migrations through your normal staging process. Do not use a production database URL; the sandbox service's lifecycle/retention jobs can mutate sandbox records. Use a separate Docker daemon/host or otherwise fully isolated staging stack if resource ownership could overlap. The policy itself creates no resources.

Set the following only for that isolated service process. Supply the `STAGING_*` values through your normal secret manager/shell, not tracked files:

```bash
NODE_ENV=production \
HOST=127.0.0.1 PORT=4406 \
DATABASE_URL="$STAGING_DATABASE_URL" \
REDIS_URL="$STAGING_REDIS_URL" \
PLOY_AI_TOKEN_SECRET="$STAGING_PLOY_TOKEN_SECRET" \
SANDBOX_AUTH_TOKEN="$STAGING_SANDBOX_AUTH_TOKEN" \
SANDBOX_PROVIDER=docker \
SANDBOX_NETWORK_ISOLATION=true \
SANDBOX_AI_URL= \
SANDBOX_PROJECT_POLICIES="$STAGING_SANDBOX_PROJECT_POLICIES" \
pnpm --filter sandbox start
```

`PLOY_AI_TOKEN_SECRET` must be a random value of at least 32 characters and match the **isolated staging** token issuer. Keep `SANDBOX_AUTH_TOKEN` in trusted staging services only. `HOST=127.0.0.1` is a local-host binding, not a remotely reachable staging configuration. A remotely deployed instance needs private service networking and appropriate ingress restrictions; do not expose the Docker socket/control-plane token publicly.

Point the isolated staging handler's existing `SANDBOX_URL` at `127.0.0.1:4406` (host:port; the handler's start script supplies its private sandbox service binding). The staging API's sandbox relay uses `SANDBOX_URL` as a full URL, for example `http://127.0.0.1:4406`. Use the matching private service address when components are in different containers/hosts. This does not re-route an existing shared production handler; a dedicated service without a matching staging handler/API is not enough.

Launch a fresh sandbox through the staging worker namespace. Verify the selected image/digest and the application's actual privilege separation with staging operator/runtime checks. Test launch, lost-response retry, process logs, cancellation and credential expiry before allowing external task input. A health check alone is not that verification.

## Capability profiles and the hardened container

An optional `capabilityProfile` selects what a policy-managed Docker sandbox may keep. Every policy-managed sandbox runs `--cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --ulimit nproc=-1:-1 --memory 4096m --memory-swap 4096m --cpus 2` (explicit `resources` replace the pids, memory and CPU defaults), mounts only its own named volume at `/sandbox`, and is never privileged. Capabilities are added only on top of that hardened baseline; adding them without it fails before Docker runs.

| Profile              | Added capabilities                        | Use                                                                                                                                  |
| -------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `isolated` (default) | none                                      | Ordinary sandboxes; the only profile Boat accepts                                                                                    |
| `minimal-supervisor` | CHOWN, SETUID, SETGID                     | A root task supervisor whose agent runs as a separate unprivileged UID. Measured minimum; production default for such task sandboxes |
| `task-supervisor`    | CHOWN, SETUID, SETGID, KILL, DAC_OVERRIDE | Legacy superset kept for existing stored policies                                                                                    |

```json
{
  "staging-project-id": {
    "organizationId": "staging-organization-id",
    "image": "ghcr.io/example/hardened-runtime@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "capabilityProfile": "minimal-supervisor"
  }
}
```

Any non-`isolated` profile binds its policy generation: an existing sandbox created under another generation or profile is never adopted. Use a new sandbox id. Selecting a profile is not hardening attestation; the application must verify inside the sandbox that it is in effect. It should refuse to launch otherwise.

The pids limit is a per-container cgroup and is the process bound for Docker sandboxes. Do not rely on `RLIMIT_NPROC` (`ulimit -u`) instead: it is counted per kernel UID, and without userns-remap a UID such as an agent's uid 10001 is the same kernel UID in every container on the host, so a per-UID cap there is shared across tenants, whether the application sets it or the container inherits it from the daemon (`--default-ulimit nproc`, dockerd `LimitNPROC`). The hardened container therefore sets `--ulimit nproc=-1:-1`, so the pids cgroup is the only process bound, and the application should set no per-UID process limit inside it. Phantom's in-sandbox probe refuses to launch when supervisor or agent report a finite `Max processes`.

### What Boat must add

Boat guests keep full capabilities for root, so on Boat the hardening is the application's in-guest UID separation only. To match the Docker hardened profile, Boat's create/command APIs need, per sandbox and reported back for verification: a capability allowlist for guest root (bounding set) plus no-new-privileges for command processes; a non-root (or non-sudo) command user; a pids limit; memory and CPU limits; a read-only root filesystem with declared writable paths; a seccomp profile; an egress policy; and inspection of the applied settings.

### What Boat cannot express

Boat's create API (`@boatdev/sdk` 1.5.0 `CreateSandboxRequest`: `type`, `ttlSeconds`, `env`, `environment`, `noEnv`, `snapshots`, `failFast`, `setupScript`, `org`, `teamId`, `from`) and command API (`command`, `cwd`, `timeoutSeconds`, `detached`, `stream`) have no field for:

- capability bounds;
- no-new-privileges;
- a pids limit;
- a read-only root filesystem;
- mounts;
- seccomp;
- egress.

Commands run as a sudo-capable user. `BoatRuntime` therefore ignores the Docker-only `harden`/network fields and **refuses** every supervisor capability profile, accepting only `isolated`. Native Boat policies additionally pin:

- the completed recipe snapshot;
- machine type `small` for a launch or resume that names no size; a call may [name](sandbox-operations.md#machine-sizes) `small`, `default` or `large` for itself;
- the project's approved TTL: 600 s unless an organization owner/admin sets another value from 1 to 10800 s (3 h) with `ploy api project sandbox-policy set-ttl` ([details](boat-native-recipes.md#approved-ttl-per-project)); a launch without a TTL gets at most 600 s, and no launch can exceed the approved value;
- `noEnv`;
- no OCI image.

The equivalent controls must be applied inside the guest by the trusted application, for example uid 10001, no-new-privs, zero agent capabilities and RLIMIT_NPROC 512 to the agent (safe there because each Boat sandbox is its own VM, so the kernel UID is not shared with other tenants). A root supervisor on Boat still holds full capabilities on its single-tenant VM.

Not applied on either provider:

- a read-only root filesystem. Policies cannot declare writable tmpfs paths yet.
- custom seccomp/AppArmor profiles.

## Boat and future binding configuration

Ordinary `ploy.yaml` sandbox image strings remain reserved/ignored. Per-binding image authorization is not implemented. Existing Boat control-plane support uses `SANDBOX_PROVIDER=boat`, `BOAT_TEMPLATE` and `BOAT_TEMPLATE_SNAPSHOT_ID` with snapshot verification. A hardened Boat template needs its own independently provisioned, pinned and verified staging resource; a Docker digest policy cannot be translated to Boat or silently fall back to its stock template.

No production/staging service was deployed, live hardened image was pulled/launched, or runtime hardening was attested by this implementation. Policy and propagation tests use local synthetic fixtures.
