# Memory of deployed workers

All deployments of a handler run in one `workerd` process, each in a JavaScript heap of its own. V8 ends the whole process when one heap is full. The limits below stop the one worker instead.

They need a build of Ploy's `workerd` that knows `workerMemoryLimitBytes`. `infra/configure-workerd-loader.sh` looks for that name in the binary. For an older build it leaves the two limits per worker out and prints `This workerd build has no memory limit per worker`, so check that line after a rollout. The script runs when the image is built, and again at start-up if the pod sets one of the variables below or `HANDLER_MEMORY_REQUEST_BYTES`.

## Settings

Set on the handler. `0` turns a limit off.

| Variable                     | Default                                          | When it is exceeded                                                                                   |
| ---------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `WORKER_CACHE_MEMORY_BYTES`  | 60% of `HANDLER_MEMORY_REQUEST_BYTES`, or 1 GiB  | The least recently used workers are unloaded and load again on their next request                     |
| `WORKER_MEMORY_BUDGET_BYTES` | 512 MiB for each worker                          | This worker is unloaded, however busy it is. Its running requests finish, the next one loads it again |
| `WORKER_MEMORY_LIMIT_BYTES`  | 1 GiB for each worker, not lower than the budget | This worker is stopped and its running requests fail. The next request loads it again                 |

The budget is for a slow leak: nobody notices that the worker is replaced. A worker counts as over budget only if it still is after a garbage collection and 5 seconds later, so using much memory for a short time is fine.

A worker whose next copy is over the budget again within 10 minutes of loading simply needs that much. That copy is kept, and only the limit applies to it. So a worker is replaced at most every 10 minutes, apart from the first time.

`WORKER_MEMORY_BUDGET_BYTES=0` switches the replacement off without a new build. The limit and the warnings stay.

The limit is the safety net. It also covers copies that were unloaded and live on because of an open stream, a WebSocket or `waitUntil()` work. A worker that is stopped twice within 10 minutes is paused for 5 seconds, then for longer, up to a minute.

Leave room in the container for the cache, one worker at its limit, and up to 2 GiB more for the moment in which that worker is stopped.

## What callers see

A request gets 503 with `Worker exceeded its memory limit.`, and `X-Ploy-Error-Code` is `memory_limit_exceeded`. While a worker is paused nothing is run, and the code is `memory_limit_paused`. A response that was already streaming is cut off.

Queue, timer, cron and workflow deliveries get the same answers, as a job may only have run beside the request that filled the memory:

| Delivery      | Worker stopped                                                                        | Worker paused                                                                                    |
| ------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Workflow      | Tried again, up to 4 tries for one invocation. The step that was cut off starts again | Waits, and asks again every 5 seconds without using up a try. Its own time limit goes on running |
| Queue message | Counts as an attempt and is retried with the queue's backoff                          | Waits, and is delivered again every 5 seconds without using up an attempt                        |
| Timer         | Fires again after 5 seconds                                                           | The same                                                                                         |
| Cron run      | Fails and is not repeated                                                             | The same                                                                                         |

A workflow does not wait for a pause if one of its steps may still be running after a gateway error, as at a [broker shutdown](broker-shutdown.md#work-that-does-not-finish): the step must not start a second time. A step that ended with its worker is not running.

The deployment's own logs get a line that says so. Its requests are stored with the outcome `exceededMemory`, which the Errors page counts as "memory limit".

## Log lines and metric

The runtime writes these to the handler's log. `name` starts with `d-<project>-<deployment>`; sizes are bytes. They contain no address, header, body, console output or error text.

| Line starts with                                             | Meaning                                                                                                               |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `dynamic Worker memory is high`                              | Half of the budget is in use, or half of the limit without a budget. At most once per copy and hour                   |
| `dropped dynamic Worker over its memory budget`              | Replaced at the budget                                                                                                |
| `kept dynamic Worker that is over its memory budget again`   | It needs that much, see above. Logged once per worker                                                                 |
| `stopped dynamic Worker at its memory limit`                 | Stopped at the limit. `cause` is `heap`, `external` or `total`                                                        |
| `paused dynamic Worker after repeated stops`                 | Stopped again, with the length of the pause                                                                           |
| `evicted dynamic Worker from loader cache`                   | The whole cache was full. `droppedWorkers` and `droppedMemory` are the copies that were unloaded and are still in use |
| `Worker reached the heap limit; the process cannot continue` | The process is about to end, and this worker is why                                                                   |

`project_analytics_hourly.failed_memory_limit` counts failed requests per project. It misses a worker that is replaced at its budget, as no request fails, so infrastructure should also count the lines above with a log-based metric. This is the one exception to [event-based collection](platform-monitoring.md#event-based-collection-not-logs): the runtime itself has no metrics endpoint. The deployment is the label, as only affected deployments create a series:

```text
filter: the containers of the handler, and
        "(dropped|stopped|paused) dynamic Worker" or "Worker reached the heap limit"
label deployment: name = d-[A-Za-z0-9_]+-([A-Za-z0-9_]+)
label action:     (dropped|stopped|paused) dynamic Worker
```

## What this cannot prevent

- One built-in call that cannot be interrupted and needs about 2 GiB more than the limit still ends the process.
- Unloaded copies that are still in use have the limit each, but none together, as ending them would cut off streams of workers that did nothing wrong. `waitUntil()` work gets at most 10 minutes. `droppedMemory` in the eviction line is their sum.
- Several workers that grow at the same time, each below its limit, can use up the container's memory.
- The handler's own workers, all started with the process, have no limit. If one of their heaps is full the process ends, and the last line above names it.
