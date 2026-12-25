# Request counters

Every request is billed from its row in `request_log`. Request counters bill the same requests without such a row: they hold numbers only and nothing about a caller. **Nothing counts requests yet.** `countRequest()` in `packages/cache/src/request-counters.ts` has no caller, so all tables and Redis keys below stay empty.

## What is kept

One counter per deployment, full hour and kind of call (`request`, `cron`, `queue`, `timer`, `workflow`, `email`): the number of requests, their CPU time, request and response bytes, and the number of responses per status class. CPU time is a whole number of nanoseconds, so that it adds up exactly.

No table has a column with a finer time than the full hour, and no id contains a time (`shortid` does).

## Way of a request

1. `countRequest()` takes a random id. One Redis script remembers the id and adds to the open counters, so that a repeated delivery is counted once. The id expires on a full hour, after one to two hours.
2. Every second the worker closes the open counters under a new name and stores them in `request_counter_batch`. A closed batch stays in Redis until it is stored, and its id stays in `request_counter_drain` until it is gone from Redis. A worker can stop at any point without losing or doubling a request. The kill switch is the one of the request log queue.
3. The billing job takes each batch once, under the lock that all billing shares. In one transaction it charges the organization, adds the CPU time to the monthly usage, adds the batch to `request_counter_hourly` and deletes it.

A batch is never added to after it was stored. `request_counter_hourly` is for charts, and nothing is billed from it.

## Same bill

Both prices are linear and are not rounded, so the price of a sum is the sum of the prices. `apps/worker/src/services/request-counters.spec.ts` sends the same traffic through the request log and through the counters and compares credits, CPU usage and the monthly limit. This holds for whole milliseconds of CPU time, which is what the runtime reports. `request_log.cpu_time` is a single-precision number, so it would round a value with more than about seven digits, while the counters would not.

## Deleted projects

A deleted project stays until its stored batches are billed; the builder looks again after a few seconds and names this as the reason while it waits. Requests that are still in Redis when the deployment goes away are billed as well, because a batch names the organization that pays. They leave no hourly row. For an existing deployment the organization is looked up when it is billed, as it is for the request log, so a moved project is charged to its new organization.

The hourly rows are deleted with the deployment. No foreign key holds up a deletion.

## Limits

- Counters that are not stored yet live in Redis only. If Redis loses its data, up to about a second of them is lost, as with the request log stream; more if the worker is down.
- Each counted request leaves an id of about 100 bytes in Redis for one to two hours.
