# Initial Linux Root supervisor executable

Status: standalone fixed executable IO and pure strict metadata schemas; **not mounted, not an authority/owner factory, not provider/image proof**. The actual Host owner alone invokes these bytes on its stored known original handle after actual Source proof, fresh nonce, lock and original RAM-owner checks. This module has no HTTP, database, provider, credential getter, replay, recovery controller or teardown interface. The existing normal Source runtime retains its initial-agent/publicSource/FIRST guard and launches the normal agent as UID/GID10001, not the recovery-paused UID10001/agent10002 arrangement.

## Pure exports and transport

`apps/sandbox/src/execution-initial-supervisor.ts` exports:

- `executionInitialSupervisorSource`: fixed standalone CommonJS `node -e` source, with no imported application framework.
- `executionInitialSupervisorSha256`: SHA256 of those exact UTF8 source bytes.
- `executionInitialSupervisorInputSchema`, `executionInitialSupervisorObservationSchema` and corresponding types.
- `parseExecutionInitialSupervisorInput` / `parseExecutionInitialSupervisorObservation`: pure guards with fixed sanitized errors; reject accessors/classes/non-plain metadata before schema parsing. Use these guards for untrusted objects, not raw Zod errors.

The helper takes **one argument**: canonical JSON public metadata encoded as canonical unpadded base64url, decoded size <=16KiB. It does not need SDK stdin. Actual Source SHA is independently derived from `process.execArgv`'s `-e` source, not an asserted input SHA. Host must compare that returned SHA with its owned fixed export and bind every echoed field/challenge to the exact invocation. Public metadata may be command arguments; **private config must never be command/source/argv/stdin content**. Only the existing SDK file API writes private config into the reserved stage. Do not log SDK payloads or Node command failures containing config.

Input (every field required; unknown fields rejected):

```typescript
{
  version: 1,
  operation: "reserve" | "install" | "start" | "observe",
  startId: hash64, requestHash: hash64, initialDescriptorHash: hash64,
  actor: { taskId, attemptId, epoch: 1, bootId, conversationId, executionExpiresAt },
  initialAgentHash: hash64,
  sourceApiUrl: canonicalHTTPS,
  runtimeSha256: hash64, configSha256: hash64, configByteLength: 1..65536,
  startIssuedAt: milliseconds, startExpiresAt: milliseconds,
  issuedAt: milliseconds, expiresAt: milliseconds,
  challenge: canonicalBase64url32Bytes,
  stagingId: lowercaseUUIDv4
}
```

`sourceApiUrl` is the **full exact actually owned canonical HTTPS endpoint**, including its path, not an origin-only approximation or arbitrary caller-selected URL. Original half-open START budget is at most30s, clipped to original execution expiry. Every call has a separate half-open fresh window <=3s. New call timestamps/challenges never replace original START identity, clocks, staging or pins. Metadata after execution/START expiry is allowed only through fresh readonly `observe` against an existing exact intent.

Success is compact JSON with exact fields:

```typescript
{
  version: 1, sourceSha256: hash64, operation, startId, requestHash,
  initialDescriptorHash, actor, initialAgentHash,
  runtimeSha256: hash64, configSha256: null | hash64,
  challenge, issuedAt, expiresAt, observedAt,
  phase: "reserved" | "installed" | "started" | "exited" | "unknown",
  process: null | { pid: positiveInteger, startTicks: decimalString, pgid: positiveInteger }
}
```

`process` is present only for an actually matching live original Root process. No PID adoption occurs; PID reuse, changed argv/exe/groups or a zombie does not qualify. An uncertain durable barrier without a start receipt returns `unknown`, never `installed`. Errors are only `EXECUTION_INITIAL_SUPERVISOR_UNKNOWN` on stderr, exit1, no stdout, no raw exception causes/private values. Pure guards throw `EXECUTION_INITIAL_SUPERVISOR_INVALID` without causes.

## Fixed filesystem and process sequence

- Runtime `/opt/phantom/runtime/index.mjs`: immutable Root-owned single-link0444 regular file; exact owned hash; all ancestors Root-owned/nonwritable/no symlinks.
- Inventory `/var/lib/phantom/recipe-inventory.json`: actual Source setup inventory, Root600/single-link/protected ancestors. Checks schemaVersion1, sourceKind `boat-setup`, matching runtimeSha256, node `v24.14.0`, UID/GID10001 and the existing setup isolation flags. Inventory labels are not independent hosted isolation proof.
- Node `/usr/local/bin/node`: only the approved Root-owned symlink to `/opt/phantom/node-v24.14.0/bin/node`; protected real target/ancestors, Root ownership, executable/non-setid/nonwritable/single-link; **actual process.version must equal v24.14.0**. A Node22 binary renamed to the approved pathname is rejected.
- Config `/var/lib/phantom/task.json`: Root-owned single-link0600, exclusive creation, exact hash/length and fsync.
- SDK stage `/home/user/.ploy-phantom-staging/<serverUUIDv4>/0.json`: SDK UID/GID1000, directory0700, bounded stable regular single-link file0600 or0644 opened `O_NONBLOCK|O_NOFOLLOW`. File0644 is safe only behind the checked0700 directory; it accommodates SDK writes without a mode parameter. Root config remains strictly0600.
- Root state `/var/lib/phantom/initial-runtime/{intent,installed,start-barrier,started}.json`: exclusive0600 files with fsync and directory fsync. The state directory is exclusively created before reserve; failures taint the instance, not a retry opportunity.

`reserve` verifies actual Root/Linux, NoAgent UID10001/10002, absence of any exact normal runtime argv token, absence of config and prior intent subtree, runtime/recipe/Node boundary, and the original budget. It exclusively fsyncs original intent before creating the SDK-owned0700 stage. Intent persists original reserve wall time, cross-process Linux `process.hrtime` monotonic milliseconds, kernel boot ID and every original input pin. `install` and `start` require that exact original intent; fresh3s calls cannot renew30s. Reboot, wall/monotonic rollback, deadline expiry and clock divergence >1s fail closed.

`install` rechecks NoAgent and exact intent; reads stable bounded SDK bytes; verifies exact config hash/length and essential fixed normal config fields, actual initial-agent canonical hash, full Source endpoint, original actor, fixed paths, managed-AI model, empty env, UID/GID10001, initialAgentHash and canonical publicSource syntax. It does not duplicate Source's authorization/FIRST framework. It exclusively creates and fsyncs Root0600 config, removes the exact SDK file and directory, **positively confirms both absent**, fsyncs the parent, then writes the install receipt. Extra files/failed cleanup prohibit a receipt and start.

`start` requires exact install receipt, freshly checked config/runtime, confirmed staging absence and NoAgent. It exclusively fsyncs a durable start barrier **before** detached spawn, then launches exactly `[process.execPath, "--no-addons", "--use-openssl-ca", runtime, config]`, cwd `/`, UID/GID0, minimal fixed environment, ignored stdio. There is no `--config` flag: normal Source main reads argv2. It records the actual Root PID, kernel start ticks and detached process-group ID after verifying actual argv/executable/UID/GID. There are no retries or metadata adoption, even after a lost acknowledgment or spawn/receipt failure.

`observe` only reads existing protected intent/receipts/config/runtime and actual `/proc` identity; it cannot create an owner or restart. It is metadata, never permission for another operation. Failure/unknown remains the actual Host owner's tainted original instance to reconcile/clean through its separately authorized lifecycle; this helper never stops a provider.

## Deterministic local verification

Use explicit Node24.2 PATH for host checks. No PostgreSQL/Redis/default connection, hosted resources, inference or paid model is used. The kernel fixture runs owned `node:22-bookworm-slim` with `--pull=never --network=none`, SDK1000, Root and agents10001/10002. It injects an independently checksum-verified Linux arm64 Node24.14.0 target into that base; the runtime is deliberately fake and non-inferencing. Fixture inventory is explicitly synthetic, not evidence that the real Source runtime or hosted provider image has been qualified.

The caller supplies `EXECUTION_INITIAL_SUPERVISOR_NODE_BINARY` explicitly. Accepted Linux arm64 binary SHA256 is `9fbdfa827e8827fe757d063f791df12f94092a4e7f0d32df758b2799114311e5`, from the official Node24.14.0 archive pinned by actual Source setup (`e7adfca03d9173276114a6f2219df1a7d25e1bfd6bbd771d3f839118a2053094`). Fixture verifies binary hash before Docker copy and restores Root ownership after Docker preserves host archive UID/GID. No downloads or fallback binary selection occur inside tests.

```sh
PATH=/Users/steebchen/.asdf/installs/nodejs/24.2.0/bin:$PATH \
RUN_EXECUTION_INITIAL_SUPERVISOR_KERNEL_TESTS=1 \
EXECUTION_INITIAL_SUPERVISOR_NODE_BINARY=/owned/verified/node-v24.14.0-linux-arm64/bin/node \
pnpm exec vitest run --no-file-parallelism apps/sandbox/src/execution-initial-supervisor.spec.ts apps/sandbox/src/execution-initial-supervisor.kernel.spec.ts
pnpm exec tsc --noEmit -p apps/sandbox/tsconfig.json
```

The kernel file yields an event-loop turn in `afterEach` so synchronous Docker probes cannot starve Vitest worker IPC across a long file. Installed Vitest3.2.3 does not honor `VITEST_RPC_TIMEOUT`; increasing that environment variable does not fix worker RPC starvation. Kernel tests are opt-in; omitting the enable flag skips them, never establishes Linux proof. Coverage includes malformed/duplicate metadata, strict schemas, wrong actual Node version, SDK ownership/modes, agent inability to read Root config, UID10001/10002 existing agents, runtime/inventory/Node tamper, symlink/FIFO/hardlink sources, source hash/length mutation, config endpoint/agent/UID/env/paused/duplicate rejection, cleanup failure, exclusive duplicate reserve/install/start, real original deadline expiry, cross-process monotonic/reboot/rollback, durable barrier uncertainty and PID-reuse refusal. All owned containers close in `finally`; no live handles are accepted.
