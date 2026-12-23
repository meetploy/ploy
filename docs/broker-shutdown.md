# Broker shutdown

The sequence and all its limits are in `apps/broker/src/shutdown.ts`. Every wait is a part of one budget of 45 seconds, counted from the first `SIGTERM` or `SIGINT`. Later signals change nothing.

## Settings

| Setting                          | Value                                                                                                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BROKER_DRAIN_SECONDS`           | How long the broker keeps answering calls after the signal. Whole seconds from 0 to 30, default 0. An invalid value is logged as an error and counts as 0. |
| Kill time of the process manager | Longer than the 45 second budget; use 60 seconds (`terminationGracePeriodSeconds`).                                                                        |

Set `BROKER_DRAIN_SECONDS` only where the next broker starts before the old one stops. It has to be set on both, as it also makes them respect each other's cron runs.

## Sequence

| Step                                                                                             | Default (0)              | `BROKER_DRAIN_SECONDS=10` |
| ------------------------------------------------------------------------------------------------ | ------------------------ | ------------------------- |
| Stop claiming cron ticks, messages, timers and workflows                                         | 0 s                      | 0 s                       |
| Close the listener and idle connections                                                          | 0 s                      | 10 s                      |
| Wait for running workflow steps                                                                  | until 30 s               | until 40 s                |
| Wait for open calls, cron runs, deliveries and timers                                            | no                       | until 40 s                |
| Hand workflows that are still running back, close Redis, flush traces (at most 3 s), exit with 0 | as soon as the waits end | as soon as the waits end  |
| Exit with 1, whatever is still running                                                           | 45 s                     | 45 s                      |

From the signal on, every answer carries `Connection: close`, so callers with a kept-alive connection open a new one, which reaches the other broker.

## Work that does not finish

| Work          | What happens to it                                                                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workflow step | The execution and the step return to pending and the next broker dispatches the step again, about a second later. The first call may still be running in the handler. |
| Queue message | Retried once it is past its visibility timeout and 15 minutes after it was claimed, or dead-lettered if that was its last attempt.                                    |
| Timer         | Fires again 60 seconds after it was claimed.                                                                                                                          |
| Cron run      | Not repeated. It is marked as failed after an hour.                                                                                                                   |

## Two brokers at once

Claims are made in Postgres, so a tick, message, timer or workflow step is started by one broker only, and the queue and workflow limits of a project hold for both together.

The runs of a cron trigger are tracked in the broker's memory. With `BROKER_DRAIN_SECONDS` set, a broker also reads the runs that another one has recorded as running. Such a run holds its trigger, and a slot of its project, for up to two minutes, counted from the later of its start and the start of the broker that reads it.

Metrics are kept per process. While two brokers run, add up counters, but take the maximum of the `ploy_nextjs_cache_*` gauges, which describe the shared Redis, and of the last operation timestamps, which stand still on a broker that is shutting down.
