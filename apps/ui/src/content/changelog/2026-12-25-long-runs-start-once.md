---
id: "10"
slug: "long-runs-start-once"
date: "2026-12-25"
title: "Long Background Work Starts Only Once"
summary: "Cron runs, queue deliveries and timers that take several minutes are no longer started a second time while the first run is still going. Each now has a clear time limit: 60 minutes for cron, 30 minutes for queues and timers."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

Work that ran for several minutes could be started a second time while the first run was still going: a cron run or a queue delivery after 5 minutes, a timer after 1 minute. A report went out twice, or an import ran next to itself. **Long background work now starts only once**, for as long as its handler runs within the limit.

## Clear limits

| Work           | Limit      | While it runs                                                       | When it reaches the limit                                    |
| -------------- | ---------- | ------------------------------------------------------------------- | ------------------------------------------------------------ |
| Cron run       | 60 minutes | Holds back its own trigger and uses one of the project's cron slots | Recorded as failed. The trigger continues with its next tick |
| Queue delivery | 30 minutes | Uses one of the project's delivery slots                            | Retried, or dead-lettered after the last attempt             |
| Timer          | 30 minutes | Does not fire again                                                 | Fires again                                                  |

- The Free plan has one cron slot, so a cron run that hangs holds back every cron trigger of its project until it ends. Set a timeout on the requests your handler makes.
- Your code may still be running when the limit is reached. Ploy does not stop it.

## When a run is cut off

- **Cron:** a run that a Ploy release or a broken connection cuts off is recorded as failed and is not started again. The trigger waits for its next tick.
- **Queues and timers:** a delivery that is cut off is repeated, so keep these handlers safe to run more than once.

---

**[Cron docs →](https://docs.meetploy.com/workers/cron#overlapping-runs)** | **[Queue retries docs →](https://docs.meetploy.com/queues#retries-and-dead-letters)**
