# Memory of deployed workers

All deployments of a handler run in one `workerd` process, each in a JavaScript heap of its own. V8 ends the whole process when one heap is full. The limits below stop the one worker instead.

They need a build of Ploy's `workerd` that knows `workerMemoryLimitBytes`. `infra/configure-workerd-loader.sh` looks for that name in the binary. For an older build it leaves the two limits per worker out and prints `This workerd build has no memory limit per worker`, so check that line after a rollout. The [target of the process](#memory-of-the-process) works the same way, with `processMemoryTargetBytes` and `This workerd build has no memory target for the process`. The script runs when the image is built, and again at start-up if the pod sets one of the variables below or `HANDLER_MEMORY_REQUEST_BYTES`. It treats `WORKER_MEMORY_REPORT_SECONDS` the same way: a build without `workerMemoryReportSeconds` starts without it, and the script prints `This workerd build cannot log the memory of all workers`.

## Settings

Set on the handler. `0` turns a setting off.

| Variable                     | Default                                          | When it is exceeded                                                                                   |
| ---------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `WORKER_CACHE_MEMORY_BYTES`  | 60% of `HANDLER_MEMORY_REQUEST_BYTES`, or 1 GiB  | The least recently used workers are unloaded and load again on their next request                     |
| `WORKER_MEMORY_BUDGET_BYTES` | 512 MiB for each worker                          | This worker is unloaded, however busy it is. Its running requests finish, the next one loads it again |
| `WORKER_MEMORY_LIMIT_BYTES`  | 1 GiB for each worker, not lower than the budget | This worker is stopped and its running requests fail. The next request loads it again                 |

`WORKER_MEMORY_REPORT_SECONDS` limits nothing. It is how often the handler logs [the memory of all workers](#memory-of-all-workers), and off by default.

The budget is for a slow leak: nobody notices that the worker is replaced. A worker counts as over budget only if it still is after a garbage collection and 5 seconds later, so using much memory for a short time is fine.

A worker whose next copy is over the budget again within 10 minutes of loading simply needs that much. That copy is kept, and only the limit applies to it. So a worker is replaced at most every 10 minutes, apart from the first time.

`WORKER_MEMORY_BUDGET_BYTES=0` switches the replacement off without a new build. The limit and the warnings stay.

The limit is the safety net. It also covers copies that were unloaded and live on because of an open stream, a WebSocket or `waitUntil()` work. A worker that is stopped twice within 10 minutes is paused for 5 seconds, then for longer, up to a minute.

Leave room in the container for the cache, one worker at its limit, and up to 2 GiB more for the moment in which that worker is stopped.

## Memory of the process

The process holds more than its workers account for. Many native objects behind JavaScript ones, such as `Headers` or both halves of a cloned body, are not counted, and memory that was freed stays with the process for later. So a handler that has once been large stays large.

`HANDLER_MEMORY_TARGET_PERCENT` (default 60, `0` switches it off) of `HANDLER_MEMORY_REQUEST_BYTES` is the line for the whole process. `HANDLER_MEMORY_TARGET_BYTES` sets it outright. Without either value there is no line. While the process is above it:

- Up to 32 MiB of freed memory go back to the system every 5 seconds, but not what was needed within the last minutes. All requests of the handler wait meanwhile, for a few milliseconds.
- If the process is still above the line after two minutes, and more than a quarter of it is unexplained, `process memory is high and not accounted for` is logged, at most once per hour.

No worker is unloaded or stopped because of this line. `processMemory` cannot be split up exactly, so it proves nothing about a single worker:

| Field                  | Meaning                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| `processMemory`        | Memory of the process, without files. Compare it with `processMemoryTarget`                     |
| `dynamicWorkerMemory`  | What the deployed workers account for, unloaded copies that are still in use included           |
| `staticWorkerMemory`   | The same for the handler's own workers                                                          |
| `freeMemory`           | Freed and still kept by the process. If this is large, more of it goes back in the next minutes |
| `unaccountedMemory`    | The rest: native objects that nobody counts, and gaps between them                              |
| `releasedMemory`       | Handed back since the process started                                                           |
| `longestReleaseMicros` | The longest time that requests had to wait for one portion, in microseconds                     |

### Which worker holds it

`WORKER_NATIVE_MEMORY_REPORT=1` (default `0`) adds an estimate for each worker while that line is due. It takes a random sample of the native objects of each worker, and an exact count of what `tee()` and `clone()` keep because one half has not been read. It works for up to 5 milliseconds every 5 seconds, and starts again after 5 minutes. A worker that looks too large is garbage collected first.

The estimate decides nothing yet: no worker is unloaded or stopped, and it counts towards no limit. It is there to be compared with real traffic, with two lines:

- `would drop dynamic Worker over its memory budget with its native memory`: with `estimatedNativeMemory` added, this worker is over `WORKER_MEMORY_BUDGET_BYTES`. At most once per copy and hour.
- `estimated the native memory of dynamic Workers`: the sum of all workers next to `unaccountedMemory`, at most once per hour. The closer the two are, the better the estimate. `longestCheckMicros` is the longest time that requests had to wait, a garbage collection included.

The estimate is usually too low, as not every object reports all it holds. It needs the line for the process and a budget. A build of `workerd` that does not know `reportNativeMemory` prints `This workerd build cannot estimate the native memory of workers`.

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

The runtime writes these to the handler's log. `name` starts with `d-<project>-<deployment>`; sizes are bytes, except in the line about all workers. They contain no address, header, body, console output or error text.

| Line starts with                                           | Meaning                                                                                                               |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `dynamic Worker memory is high`                            | Half of the budget is in use, or half of the limit without a budget. At most once per copy and hour                   |
| `dropped dynamic Worker over its memory budget`            | Replaced at the budget                                                                                                |
| `kept dynamic Worker that is over its memory budget again` | It needs that much, see above. Logged once per worker                                                                 |
| `stopped dynamic Worker at its memory limit`               | Stopped at the limit. `cause` is `heap`, `external` or `total`                                                        |
| `paused dynamic Worker after repeated stops`               | Stopped again, with the length of the pause                                                                           |
| `evicted dynamic Worker from loader cache`                 | The whole cache was full. `droppedWorkers` and `droppedMemory` are the copies that were unloaded and are still in use |
| `process memory is high and not accounted for`             | See [Memory of the process](#memory-of-the-process). Names no worker                                                  |
| `would drop dynamic Worker over its memory budget`         | See [Which worker holds it](#which-worker-holds-it). Nothing was dropped                                              |
| `memory of each loaded dynamic Worker`                     | The size of all workers, [see below](#memory-of-all-workers). Only with `WORKER_MEMORY_REPORT_SECONDS`                |
| `Worker reached the heap limit`                            | The process is about to end, and this worker is why. Often logged twice                                               |

`project_analytics_hourly.failed_memory_limit` counts failed requests per project. It misses a worker that is replaced at its budget, as no request fails, so infrastructure should also count the lines above with a log-based metric. This is the one exception to [event-based collection](platform-monitoring.md#event-based-collection-not-logs): the runtime itself has no metrics endpoint. The deployment is the label, as only affected deployments create a series:

```text
filter: the containers of the handler, and
        "(dropped|stopped|paused) dynamic Worker" or "Worker reached the heap limit"
label deployment: name = d-[A-Za-z0-9_]+-([A-Za-z0-9_]+)
label action:     (dropped|stopped|paused) dynamic Worker
```

## Memory of all workers

`WORKER_MEMORY_REPORT_SECONDS=600` makes each handler process write one line every 10 minutes that says where its memory is:

```text
memory of each loaded dynamic Worker; namespace = loader; processMegabytes = 1200; workers = 9; workerMegabytes = 700; otherWorkers = 7; otherMegabytes = 90; name = d-…; megabytes = 400; liveMegabytes = 310; ageSeconds = 900; name = d-…; megabytes = 210; ageSeconds = 60
```

| Field                             | Meaning                                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `processMegabytes`                | The memory of the whole process                                                                                                             |
| `workers`, `workerMegabytes`      | All loaded copies together, garbage included, also those that were unloaded and are still in use                                            |
| `otherWorkers`, `otherMegabytes`  | The part of them that is not named: copies up to 50 MB, and all after the 20 largest                                                        |
| `name`, `megabytes`, `ageSeconds` | One copy, the largest first. `megabytes = loading` is a copy that is still loading and has no size yet, not one that is busy with a request |
| `liveMegabytes`                   | The size without garbage, as far as the last full garbage collection found it. The budget and the limit are compared with this one          |
| `droppedForSeconds`               | The copy was unloaded that long ago and is still in use                                                                                     |

How to read it:

- `processMegabytes` minus `workerMegabytes` is what no worker explains: the runtime itself, the handler's own workers, memory that was freed and not given back yet, and memory that the runtime holds for a worker without counting it. The budget and the limit per worker do not see this part.
- `megabytes` far above `liveMegabytes` is mostly garbage or memory added since the last full collection. Such a worker can be above the budget here and is rightly not replaced. So choose a budget from `liveMegabytes`, over several lines.
- A copy without `liveMegabytes` had no full collection yet, which is common below a few hundred MB. Nobody knows then how much of it is garbage.
- 1 MB is 1,000,000 bytes here, so the default budget of 512 MiB is 537 MB and the limit of 1 GiB is 1074 MB.

The sizes are those of the check that runs every 5 seconds anyway. Nothing is measured for the line, and it holds nothing of a worker but its name.

## What this cannot prevent

- One built-in call that cannot be interrupted and needs about 2 GiB more than the limit still ends the process.
- Unloaded copies that are still in use have the limit each, but none together, as ending them would cut off streams of workers that did nothing wrong. `waitUntil()` work gets at most 10 minutes. `droppedMemory` in the eviction line is their sum.
- Several workers that grow at the same time, each below its limit, can use up the container's memory.
- The handler's own workers, all started with the process, have no limit. If one of their heaps is full the process ends, and the last line above names it.
