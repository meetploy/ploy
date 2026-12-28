---
id: "11"
slug: "workflow-steps-cut-off"
date: "1970-01-01" # set on release day, then remove draft
draft: true
title: "Interrupted Workflow Steps Say Why They Failed"
summary: "A workflow step that loses its server while it runs is no longer started a second time, and it fails with the real reason, not only with an exceeded time limit. A result that arrives after the step has failed no longer changes it."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

When the server that runs a workflow step is restarted, Ploy cannot know whether the step has done its work. Such a step could be started a second time, or fail with "exceeded timeout" as if your code had been too slow. **Interrupted workflow steps** are now left alone and say what happened.

## What changes

| Situation                                       | Before                              | Now                                          |
| ----------------------------------------------- | ----------------------------------- | -------------------------------------------- |
| A running step is cut off                       | Could be started a second time      | Not started again, and shows a note          |
| No result arrives within the step's time limit  | Failed with "exceeded timeout" only | Fails and says that it was cut off           |
| Ploy is restarted meanwhile and no result comes | Failed with "exceeded timeout" only | Fails and says that it may have been cut off |
| A result arrives after the step has failed      | Changed the step to completed       | Is ignored                                   |

A step that is cut off is not started again, because it may already have charged a card or sent an email. If its code still runs, it can finish as usual.

If you host Ploy yourself, set `BROKER_DRAIN_SECONDS` as described in the [self-hosting guide](https://docs.meetploy.com/self-host#broker-shutdown). Without it, a step that runs for more than 30 seconds while the broker is replaced is still started a second time.

## Protect your side effects

Steps are not exactly-once: a step can fail although its side effect happened. Use an idempotency key of your own, so that you can trigger the workflow again safely:

```typescript
await step.run("charge", async () =>
  payments.charge({ orderId, idempotencyKey: `charge-${orderId}` }),
);
```

## Give long steps more time

A step may run for 2 minutes by default, with all its retries together. Raise the limit in `ploy.yaml`, in seconds:

```yaml
workflow:
  ORDER_FLOW:
    name: order_processing
    timeout: 1800
    step_timeout: 600
```

---

**[Workflow docs →](https://docs.meetploy.com/workflows#steps-that-are-cut-off)** | **[Self-hosting guide →](https://docs.meetploy.com/self-host#broker-shutdown)**
