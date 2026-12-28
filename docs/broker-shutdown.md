# Broker shutdown

The sequence and all its limits are in `apps/broker/src/shutdown.ts`. Every wait is a part of one budget of 45 seconds, counted from the first `SIGTERM` or `SIGINT`. Later signals change nothing.

## Settings

| Setting                          | Value                                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BROKER_DRAIN_SECONDS`           | How long the broker keeps answering calls after the signal. Whole seconds from 0 to 30, default 0. A higher value counts as 30; an invalid one is logged as an error and counts as 0. |
| Kill time of the process manager | With `BROKER_DRAIN_SECONDS`, longer than the 45 second budget: use 60 seconds (`terminationGracePeriodSeconds`). Without it, at most 30 seconds.                                      |

Set `BROKER_DRAIN_SECONDS` only where the next broker starts before the old one stops. It has to be set on both, as it also makes them respect each other's cron runs and workflows.

- The hosting order and the code belong together. If the broker is rolled back to a version without `BROKER_DRAIN_SECONDS`, roll the hosting order back as well, so that the old broker stops before the new one starts. An older version ignores the setting and does not respect the runs of another broker.
- A kill time above 30 seconds belongs together with `BROKER_DRAIN_SECONDS`. Never set it alone: without the setting, a workflow step that is still running after 30 seconds is handed back and started again, although its first run goes on. What the step does can then happen twice.

## Sequence

| Step                                                                                                      | Default (0)              | `BROKER_DRAIN_SECONDS=10` |
| --------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------- |
| Stop claiming cron ticks, messages, timers and workflows                                                  | 0 s                      | 0 s                       |
| Close the listener and idle connections                                                                   | 0 s                      | 10 s                      |
| Wait for running workflow steps                                                                           | until 30 s               | until 40 s                |
| Wait for open calls, cron runs, deliveries and timers                                                     | no                       | until 40 s                |
| Settle workflows that are still running (see below), close Redis, flush traces (at most 3 s), exit with 0 | as soon as the waits end | as soon as the waits end  |
| Exit with 1, whatever is still running                                                                    | 45 s                     | 45 s                      |

From the signal on, every answer carries `Connection: close`, so callers with a kept-alive connection open a new one, which reaches the other broker.

## Work that does not finish

With `BROKER_DRAIN_SECONDS` set, **a workflow step that still runs when the wait ends is never started a second time.** The broker leaves its execution as it is, and the recovery is slower in return:

- If the step finishes after all, the next broker takes its result. The execution goes on with its next step once the recovery finds it: at least 5 minutes after it was dispatched, and at least 5 minutes after the next broker started. The workflow's own time limit (10 minutes by default) keeps running meanwhile, and a workflow whose limit ends first fails.
- If the step is cut off, it fails at its time limit (2 minutes by default), and the workflow with it. The limit covers all attempts of the step together.
- A result that arrives after that is ignored: a failed step stays failed, and a workflow that has ended stays as it is.

Without `BROKER_DRAIN_SECONDS` this does not hold. A step that runs longer than 30 seconds after the broker was told to stop is started a second time by the next broker.

| Work                                   | What happens to it                                                                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Workflow step                          | Not started again, see above.                                                                                                                          |
| Workflow step, without the setting     | The execution and the step return to pending after 30 seconds, and the next broker starts the step again.                                              |
| Workflow whose handler was unavailable | Returns to pending, unless a step is running, and the next broker dispatches it about a second later.                                                  |
| Queue message                          | Retried 15 minutes after it was claimed, or 2.5 minutes after its claim was last renewed if that is later. Dead-lettered if that was its last attempt. |
| Timer                                  | Fires again 60 seconds after its claim was last renewed.                                                                                               |
| Cron run                               | Never repeated. It is marked as failed after 65 minutes on every plan, and the trigger goes on at its next tick.                                       |

## Two brokers at once

Claims are made in Postgres, so a tick, a message and a workflow dispatch are taken by one broker only, and the queue and workflow limits of a project hold for both together.

**Workflows.** An invocation may spend a long time outside its steps, and only the broker that dispatched it knows that it still runs. With `BROKER_DRAIN_SECONDS` set, a broker therefore recovers no execution without an active step during its first 5 minutes. Later it leaves those that were dispatched since alone until no call can still be open: 30 seconds longer than the workflow's own time limit, so 10.5 minutes by default.

This does not hold for a dispatch of its own that it knows to have ended. It recovers such an execution 5 minutes after the dispatch, as it does without the setting, unless a step is still active. There are two cases:

- **The call was cut off**, for example because the handler was stopped or crashed. The next dispatch goes on with the completed steps. If the earlier handler still runs after all, it is refused at its next step, see below. A step that was running when the call was cut off is not started again. Its `error_message` says that it was cut off, and so do the errors of the step and the workflow when one reaches its limit. A broker that leaves a running step behind when it stops notes that Ploy was restarted, as it will not see whether the call is cut off later. If a note cannot be saved, the errors say only that the limit was exceeded.
- **The broker could not save the end**, for example while the database was unavailable. It knows the end when the handler has answered every call of the dispatch, or when it had sent none. After a gateway error a step may still run, so the execution waits for the full time. Its own time limit ends before that, so it then fails.

Only the broker that made the call knows this. If it stops first, the next one recovers the execution 5 minutes after its own start. In every case the workflow's own time limit keeps running.

The broker repeats a call only if no handler could be reached, or after a 502, 503 or 504. A call that was cut off or that reached its limit is not repeated, because the handler may still run it. After a cut-off call the execution is recovered as described above. At the limit of the call the workflow has reached its own time limit, so it fails.

Each dispatch carries an id in `X-Ploy-Workflow-Dispatch`, which the handler sends back with every step and outcome call. The broker refuses the calls of a dispatch that another one has replaced with 409. The handler recognizes this refusal by its text, `Replaced by a later dispatch`, and ends the invocation quietly, like a suspension: neither the workflow's `onError` nor an agent's `onRunError` is called for it. A broker that predates the header sends no id and refuses nothing, so a newer handler works with it as before. A handler that predates the header sends no id, and its calls are accepted as before; only the output of a completed step is safe from them. A dispatch that the broker repeats itself, after a gateway error, keeps its id.

**Cron.** The runs of a cron trigger are tracked in the broker's memory. With `BROKER_DRAIN_SECONDS` set, a broker also reads the runs that another one has recorded as running, and the brokers claim in turns. A broker renews the claim of a cron run every 20 seconds while the run goes on, for up to 60 minutes (15 on the Free plan of hosted Ploy, where `HOSTED` is `true`), so the run holds its trigger, and a slot of its project, in the other broker as well. After the broker has stopped, the run holds them for two more minutes. A broker that has just started respects every run recorded as running for its first two minutes, because an earlier version does not renew its claims.

Metrics are kept per process. While two brokers run, add up counters, but take the maximum of the `ploy_nextjs_cache_*` gauges, which describe the shared Redis, and of the last operation timestamps, which stand still on a broker that is shutting down.

## When a handler stops

The broker finds the handlers through DNS, which can go on naming a handler for a while after it was told to stop. After `SIGTERM`, a handler refuses new calls on its internal port, 8081, within milliseconds, also while an earlier call still runs there. The broker then sends the call to the next handler, so the work runs there at once and no attempt is used up. Calls that a handler already runs go on to their end, and then it exits with 0. The preflight port, 8082, is not affected.

The public port, 8080, refuses new requests in the same way. Open answers, streams and WebSockets go on to their end. The proxy in front of the handlers has to send a refused request to another handler. For Caddy this takes both of these in its `reverse_proxy`:

- `lb_retries`. Caddy repeats a refused request with any method, because nothing was sent.
- `fail_duration`, unless the `lb_policy` itself avoids a handler that just refused. Without it, a policy that prefers one handler for a host picks the same one for every retry, and the client gets a 502 at once.

`max_fails` says how often a handler has to refuse before such a policy picks another one, so `lb_retries` must be at least as high. With `max_fails 2` and `lb_retries 2`, the last try reaches the next handler. If that one refuses as well, the client gets a 502.

In the few milliseconds before a port is closed, a call or a request can still get a connection. It is then reset at once, and the handler has not read it. Caddy repeats such a request only if it is a `GET`, unless `lb_retry_match` says otherwise.

Both ports accept connections shortly before the handler can answer, while it starts. Such a connection waits and is then answered. So a readiness or startup check has to be an HTTP request, not a TCP connection.

`infra/handler-listen.pl` does this in the handler image. With a single handler, a refused call or request ends like any while no handler can be reached.
