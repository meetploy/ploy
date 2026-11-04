# Root-private guest journal primitive

Status: local and unmounted. `execution-guest-journal.ts` provides a self-contained Linux filesystem primitive for a future fixed Root controller. It does not authorize, dispatch or observe any application operation, install a runtime, produce a signed receipt, mount a socket/HTTP route, or change any advertised capability.

## Actual boundary

- Calls must run inside the exact protected Root controller process: same PID/start ticks, immutable assignment, Root boot/controller identity and pinned helper bytes. A separate Root child cannot open the journal as that controller.
- Fixed paths only, under `/run/ploy/execution-controller/guest-journal`. Root-owned non-writable ancestors, private single-link regular files, `O_NOFOLLOW`, exclusive writes and file/directory fsync protect every record. Unknown or partial birth is permanent hold, not an initialization retry.
- The initial context pins the application runtime and application bootstrap hashes. Every use rereads it and the actual controller. A process-global original wall/monotonic deadline survives object reopen; backward clocks and observed integrity loss permanently quarantine old handles and new instances.
- A first fsynced nonce barrier contains the entire immutable descriptor before a stage intent can become usable. Bounded inspection of at most 512 barriers rejects original nonce, idempotency and fixed-stage reuse, including a crash between the barrier and stage intent. Chunk slots are fixed indices 0..255; there are no caller-selected filesystem paths.
- Handles are unforgeable per-instance objects. Only a newly persisted intent yields a handle. Dispatch has a separate exclusive durable marker; terminal metadata follows dispatch once. Reopen and reads never reconstruct handles or adopt uncertain work.

## Required future integration

The descriptor's `assertionNonceHash` commits the **original signed ExecutionAssertion nonce**, never the fresh per-use Root observation nonce. `executionAssertionHash`, `requestHash`, `idempotencyHash` and the expected stage must be independently derived by the fixed authenticated Root dispatcher from its immutable private handle and the actual committed Ploy claim. Customer JSON, a Source callback or this journal is not authority.

`reserve`, `markDispatched` and `commit` are low-level bookkeeping, not workflow-stage or cryptographic proof producers. In particular, the opaque completion hash alone proves no successful effect. The future fixed dispatcher must verify the actual Source/Ploy three-part use proof, original lifetime, own stage, full business request and committed transfer manifest, and revalidate at each actual queued/streaming effect. It must record completion only from its own observed fixed operation. The primitive deliberately contains no process spawning or server and cannot substitute for those requirements.

The existing installed minimal controller does not import this module. It cannot be retrofitted, rebound or silently re-enrolled. A later allowlisted allocation-time controller recipe must include and pin the complete guest implementation before this primitive is used. No platform/provider signing key belongs in the guest.

## Deterministic verification

`RUN_EXECUTION_GUEST_KERNEL_TESTS=1 pnpm test:unit apps/sandbox/src/execution-guest-journal.spec.ts --no-file-parallelism`

Seventeen owner cases and three retained independent fault cases run against actual Linux Root/filesystem behavior in owned, network-disabled `node:22-bookworm-slim` containers, including PID/start/hash checks, UID 10001 denial, symlink/hard-link/partial-file rejection, crash/reopen non-adoption, nonce/idempotency replay, original deadline, clock rollback and integrity quarantine. Containers have bounded memory/PIDs, use an already installed image and are removed afterward. The fixture's Root IPC driver is synthetic test infrastructure, not the proposed production authenticated channel. These cases are not hosted isolation, provider expiry or recovery proof.
