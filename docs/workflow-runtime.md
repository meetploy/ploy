# Workflow retry and acknowledgement contract

The canonical execution engine (`packages/shared/src/workflow-step-runtime.ts`) is used by generated local workers and generated production workers. The production adapter (`apps/handler/src/workflow-runtime-code.ts`) retains private broker bindings and workflow log context. The Next.js build copies the canonical engine into its published package; there is no independent retry implementation or dependency on a private package at runtime.

## API

- `step.run(name, fn, { retries?: number | false, input?: unknown })`: `retries` counts additional callback executions after a callback throws. `false` is an additive alias for `0`. Existing numeric options, function signatures, and defaults are preserved: generated workers normally default to three; the Next.js development route defaults to zero. The obsolete standalone typed handler module is not restored.
- Callback retry counts must be non-negative safe integers. Invalid values fail before running the callback.
- With a suspendable dispatcher, `step.sleep(ms)` persists its wake-up deadline and suspends the invocation without a process-local timer. Replay uses that same deadline; completed elapsed sleeps are skipped. Legacy non-suspendable callers retain process-local timers. Durations must be finite, non-negative, and within the supported persisted Date range. Legacy process-local timers are limited to 2,147,483,647 milliseconds; durable sleeps retain longer deadlines.
- Successful callback output must be JSON-serializable. Serialization or completion transport failure is an acknowledgement error, not a callback failure.

## Acknowledgements

Every start/retry/complete/fail acknowledgement checks HTTP status and its success response. Legacy step/start responses with an explicit boolean `alreadyCompleted` are accepted without `success`; explicit rejection is never accepted. Repeatable terminal writes (step/workflow complete/fail) allow two additional acknowledgement requests, with 100/200 ms backoff and the same serialized body. Transport/parse failures and HTTP 408/429/5xx are retryable; permanent HTTP failures and explicit application rejection are surfaced immediately. Start and append-only retry-history writes are not blindly repeated.

One refusal is not uncertain: HTTP 409 with the error `Replaced by a later dispatch`, which the broker sends when another dispatch runs the execution. The invocation then ends like a suspension, whichever call was refused: user code sees an error named `WorkflowSuspension`, `onError` is not called for it, nothing more is sent, and the wrapper answers `{ success: true, suspended: true, resumeAt }`. The broker ignores that answer, as the dispatch is no longer the current one. Any other 409 is an acknowledgement error.

A successful callback is never rerun by acknowledgement retries. Exhausted acknowledgement failures propagate as `WorkflowAcknowledgementError`; they do not invoke `onError`, record a callback retry/failure, or fail the workflow. A context remembers acknowledgement errors even if user code wraps or catches them. Workflow completion is outside the workflow callback failure catch.

Generated wrappers and the Next.js development route return HTTP 202 with `{ success: false, acknowledgementPending: true, error }` for reported acknowledgement uncertainty, rather than a retryable execution failure. This is **not successful completion**. The broker and emulator persist `[ploy:workflow-acknowledgement-pending]` in the running execution's error field. Held executions are excluded from automatic timeout failure, stalled recovery, and orphan recovery. They require investigation/reconciliation or explicit cancellation; no recovery UI or new database status is added. A failed hold persistence write is logged, not converted into workflow failure.

## Boundaries and gaps

- No exactly-once external effects: a process may crash after a charge/send succeeds but before completion is stored. Even `retries: false` cannot prevent a later replay of an uncommitted callback. Use provider idempotency keys or reconcile uncertain effects.
- A delivered uncertainty response is held; a lost entire execution response, host/process loss, or failed hold persistence cannot establish that durable hold. Existing broker delivery retries and best-effort crash recovery can still replay uncommitted work. This change is not a distributed lease or atomic side-effect transaction protocol.
- Fresh-main durable scheduling is preserved: suspendable invocations run one new step at a time, persist sleep deadlines, and resume through broker/emulator polling. Legacy non-suspendable callers still wait on process-local timers. Acknowledgement uncertainty takes precedence over suspension and holds the execution instead of scheduling an unsafe replay.
- No production rollout, schema migration, or infrastructure configuration is part of this change.

## Verification

```sh
pnpm exec turbo run build --filter=broker --filter=handler --filter=@meetploy/nextjs --filter=@meetploy/start --cache=local:rw
pnpm exec tsc -p packages/emulator/tsconfig.json --noEmit
pnpm exec vitest run packages/shared/src/workflow-step-runtime.spec.ts packages/nextjs/src/handler.spec.ts packages/emulator/src/runtime/workflow-acknowledgement.spec.ts packages/emulator/src/runtime/workflow-runtime.spec.ts packages/emulator/src/services/workflow-service.spec.ts apps/broker/src/workflow-acknowledgement.spec.ts apps/broker/src/workflow.spec.ts --exclude '**/.worktrees/**' --no-file-parallelism
```

The fault suite executes generated JavaScript, the canonical engine, and the Next.js adapter rather than only simulating the retry loop. It covers lost replies, HTTP failures, rejected/malformed acknowledgements, exhausted acknowledgement retries, callback retry opt-out/metadata, nested error propagation, serialization failure, sleep replay, SQLite commit-before-reply-loss, and dispatcher recovery/timeout holds. SQLite uses a local in-memory database; these checks do not require Docker or production access.
