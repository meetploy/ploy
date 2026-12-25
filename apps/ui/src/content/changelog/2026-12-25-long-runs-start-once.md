---
id: "10"
slug: "long-runs-start-once"
date: "2026-12-25"
title: "Long Background Work Starts Only Once"
summary: "Cron runs, queue deliveries and timers that take several minutes are no longer started a second time while the first run is still going. Each now has a clear time limit: 60 minutes for cron (15 on the Free plan), 30 minutes for queues and timers."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

Work that ran for several minutes could be started a second time while the first run was still going: a cron run or a queue delivery after 5 minutes, a timer after 1 minute. A report went out twice, or an import ran next to itself. **Long background work now starts only once**, for as long as its handler runs within the limit.

## Clear limits

| Work           | Limit                           | While it runs                                                       | When it reaches the limit                                            |
| -------------- | ------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Cron run       | 60 minutes, 15 on the Free plan | Holds back its own trigger and uses one of the project's cron slots | Recorded as failed. The trigger continues at its next scheduled time |
| Queue delivery | 30 minutes                      | Uses one of the project's delivery slots                            | Retried, or dead-lettered after the last attempt                     |
| Timer          | 30 minutes                      | Does not fire again                                                 | Fires again                                                          |

- The Free plan has one cron slot, so a cron run that hangs holds back every other cron trigger of its project. That is why its limit is shorter: after 15 minutes the slot is free, and the trigger that has waited longest goes next. A scheduled time that has to wait for more than a minute is skipped. Set a timeout on the requests your handler makes.
- Self-hosted Ploy has a limit of 60 minutes for a cron run on every plan.
- Ploy does not stop your code when the limit is reached, so the next run can start while it is still running.

## When a run is cut off

- **Cron:** a run that a Ploy release or a broken connection cuts off counts as failed, is never started again, and waits for its next scheduled time. For a daily job that is the next day, so let your handler catch up on what the last run missed.
- **Queues and timers:** a delivery that is cut off is repeated, so keep these handlers safe to run more than once.

---

**[Cron docs →](https://docs.meetploy.com/workers/cron#when-a-run-is-cut-off)** | **[Queue retries docs →](https://docs.meetploy.com/queues#retries-and-dead-letters)**
