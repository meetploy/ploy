# Fixed Root recipient RPC primitive

`apps/sandbox/src/execution-guest-rpc.ts` is an **unmounted** Root-owned transport primitive, not a provider adapter, installed controller recipe or execution grant. It owns one `ExecutionGuestRecipient` in the actual controller process. Its protected allocation-time public bootstrap is exactly `{target,trust,operatorOrigin}`; a static public pin is not proof of current enrollment or registration.

## Internal interface

- `executionGuestRpcRequestSchema`, `executionGuestRpcResponseSchema`, `executionGuestRpcErrorSchema`; corresponding `ExecutionGuestRpcRequest` / `ExecutionGuestRpcResponse` types. No new public Core export.
- `ExecutionGuestRpc`: constructor consumes the protected public bootstrap, `listen()` opens only `/run/ploy/execution-controller/recipient.sock` (Root 0600), `dispatch()` handles one canonical frame, and `close()` permanently closes its recipient instance.
- `executionGuestRpcBridge(path, sha256)`: accepts only `/home/user/.ploy/env/<canonical-v4-UUID>.recipient.json`. The eventual fixed helper subcommand is `recipient-rpc <path> <lowercase-SHA256>`; **that installed subcommand and its build artifact are not implemented here**. The bridge does not accept a command, callback, alternate socket or arbitrary path.
- Request limit 65,536 bytes; response limit 32,768 bytes. One canonical JCS object, EOF framing, fatal UTF-8 decoding. The socket frame and bridge retain their original wall/monotonic budget, at most three seconds; queueing, staged-file reads and decoding do not restart it.

Every request has exactly `version:1`, `authorityClass:"root-transport-request"`, `operation`, full `target`, fresh canonical 32-byte `challenge`, `issuedAt`, `expiresAt`, and `payload`. Expiry is half-open and at most `min(issuedAt+3000, originalExecutionExpiresAt)`.

| Operation | Exact payload | Result |
| --- | --- | --- |
| `observe` | `{recipientChallenge}` | `{state:"observed",observation}` |
| `provision` | `{envelope,evidence,grant,ready}` | `{state:"committed",receipt}` |
| `read-completed` | `{provisionId,envelopeHash}` | `{state:"committed",receipt}` or `{state:"pending",provisionId}` |

The observation's original challenge differs from the fresh RPC challenge. Later RPCs cannot refresh its original 30-second lifetime or a shorter signed grant/evidence lifetime. RPC nonces are single-use, with a fixed per-boot maximum of 4,096; exhaustion holds rather than rekeys.

Successful replies have exactly `version:1`, `authorityClass:"root-transport-response"`, `operation`, `target`, `challenge`, original request `issuedAt` / `expiresAt`, and `result`. The echoed times are not new freshness evidence. A receipt contains only `{state:"committed",provisionId,envelopeHash,ticketHash}`. Hosts must compare it against their own original intent and ticket commitment. Failed, malformed, expired and unknown outcomes return only `{version:1,authorityClass:"root-transport-error",state:"unknown"}`; no body, stack or raw secret is echoed.

Completed reads require the current original Root process/helper/state and an actually committed receipt retained in that same process's memory. They never reconstruct completion from an on-disk intent, return another intent's receipt, reseal, reinstall or adopt a restarted process. `pending` is not permission to retry.

## Staging and verification

The public staging file carries only bounded metadata and sealed ciphertext, never a raw ticket or signing key. Ancestor symlinks, final symlinks, non-regular files, multiple links, oversized/changing files and a wrong digest deny. Linux directory descriptors anchor each `O_DIRECTORY|O_NOFOLLOW` path component through the current process's protected `/proc/self/fd` handles, rather than relying on racy `lstat` checks alone. The final open is nonblocking: the retained Linux FIFO oracle first reproduced a blocked Root bridge before the regular-file check; it passes after adding `O_NONBLOCK|O_NOFOLLOW` and retaining the pre-I/O budget.

Run `RUN_EXECUTION_GUEST_KERNEL_TESTS=1 pnpm exec vitest run apps/sandbox/src/execution-guest-rpc.spec.ts apps/sandbox/src/execution-guest-recipient.spec.ts --no-file-parallelism` after building dependencies. Nine RPC cases use a real Root Linux process, one self-hashed bundle containing the entire fixture/controller, RPC, recipient and dependencies, a real Unix socket and a genuine synthetic host-signed provision grant. They cover committed/lost-response receipt reads, cross-intent denial, canonical frames, replay/scope denial, the fixed public staging bridge, original observation expiry, pending holds, UID 10001/10002 socket denial and the FIFO regression. Synthetic signer private keys remain on the host; only their public trust enters the guest.

Two additional retained temporal oracles first failed: final socket validation/response decoding could cross the bridge deadline before success was delivered, and a longer signed grant could finish provisioning after the shorter RPC window (the outer reply was unknown, but a later read exposed a committed receipt). The bridge now checks the same original clocks immediately before resolving. The recipient accepts only a validated internal data-only optional transport window, which can only shorten its original signed wall/monotonic bounds; RPC passes its original window through every intent/decrypt/fsync/receipt boundary. Both original oracles and the monotonic-only variant pass; expiry at intent fsync leaves permanent unknown with no secret or usable completed receipt. No transport callback or new wire field is accepted.

Still required: production helper boot/CLI mounting and deterministic complete-bundle pin, actual current trust/registration and provider-handle observation, a host-owned ticket registry/provision producer, authenticated read transport/one-shot execution handles, genuine bootstrap completion and positive Source ACK, and hosted isolation. No production configuration, provider operation, operator pin or feature activation follows from this primitive.
