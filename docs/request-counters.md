# Request counters

Every request is billed from its row in `request_log`. Request counters bill the same requests without such a row: they hold numbers only and nothing about a caller. They are used for projects whose [request logs are off](request-logs-setting.md). As long as no project turned them off, all tables and Redis keys below stay empty.

## What is kept

One counter per deployment, full hour and kind of call (`request`, `cron`, `queue`, `timer`, `workflow`, `email`): the number of requests, their CPU time, request and response bytes, the number of responses per status class, and the number of failed requests per category. CPU time is a whole number of nanoseconds, so that it adds up exactly.

A request failed if its status was 500 or more, or if the app broke off after the status was sent (`countedFailureOfOutcome()`). A client that leaves early is no failure. The handler knows the category (`countedFailure()`); it is the same as in the diagnostics of a request with full logs: `platform_dependency`, `platform_runtime`, `application_input` (a limit), `application_exception`, `application_response` or `unknown`. Failures are not billed.

No table has a column with a finer time than the full hour, and no id contains a time (`shortid` does).

## Way of a request

1. `countRequest()` adds to the open counters in Redis. No id of the request is kept. A value that cannot be added counts as 0, so that the request itself is still counted.
2. Every second the worker closes the open counters under a new name and stores them in `request_counter_batch`. A closed batch stays in Redis until it is stored, and its id stays in `request_counter_drain` until it is gone from Redis. A worker can stop at any point without losing or doubling a request. The kill switch is the one of the request log queue. When the worker stops, its last drain runs while the jobs finish and takes 5 seconds at most; what is left waits in Redis.
3. The billing job takes each batch once, under the lock that all billing shares. In one transaction it charges the organization, adds the CPU time to the monthly usage, adds the batch to `request_counter_hourly` and deletes it.

A batch is never added to after it was stored. `request_counter_hourly` is for charts, and nothing is billed from it.

## Never charged twice

A request is sent to its counter **at most once**. Nothing could recognise a second delivery, because no trace of a single request is kept, so every sender must not repeat one:

- The handler sends each request once and does not try again after an error. The runtime does not repeat it either.
- The Redis client repeats a command by default when the connection broke before the answer came. `requestCounterRedisClient` has this turned off. Never count through another client, and never retry `countRequest()` after an error: Redis may have counted the request before the error.

So a lost answer costs at most that request, in the customer's favour. This does not depend on what Redis still knows, and holds when Redis is full or was restarted.

From the first batch on, repeating is safe, because the id of the batch is stored in the same transaction as its counts.

## Memory in Redis

Redis is shared with the caches. The counters are one hash with up to 16 fields per deployment, hour and kind of call, however many requests there are.

- At most 100,000 counters are open (`MAX_OPEN_REQUEST_COUNTERS`). A request that needs another one is then not counted, and the internal API logs an error.
- At most one closed batch waits, also while Postgres is down.
- Both together stay below 50 MB.
- No key expires, so the policy `volatile-lru` never drops a counter to make room. If nothing can be dropped, a request is counted whole or not at all.

## Same bill

Both prices are linear and are not rounded, so the price of a sum is the sum of the prices. `apps/worker/src/services/request-counters.spec.ts` sends the same traffic through the request log and through the counters and compares credits, CPU usage and the monthly limit. This holds for whole milliseconds of CPU time, which is what the runtime reports. `request_log.cpu_time` is a single-precision number, so it would round a value with more than about seven digits, while the counters would not.

## Deleted projects

A deleted project stays until its stored batches are billed; the builder looks again after a few seconds and names this as the reason while it waits. Requests that are still in Redis when the deployment goes away are billed as well, because a batch names the organization that pays. They leave no hourly row. For an existing deployment the organization is looked up when it is billed, as it is for the request log, so a moved project is charged to its new organization.

The hourly rows are deleted with the deployment. No foreign key holds up a deletion.

## Limits

- Counters that are not stored yet live in Redis only. If Redis loses its data, up to about a second of them is lost, as with the request log stream; more if the worker is down.
- Whatever is counted while the internal API cannot reach Redis is not billed.
