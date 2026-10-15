---
id: "3"
slug: "queues-and-workflows"
date: "2026-01-09"
title: "Queues and Workflows"
summary: "Workers can now send messages to durable queues and run multi-step workflows whose completed steps are saved as they go. Each is one binding in ploy.yaml, and the dashboard shows every queue message and workflow execution."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

A request that sends an email, charges a card, and updates three systems either makes the user wait for all of it or loses work when one call fails halfway through. **Queues and Workflows** move that work out of the request: queues for fire-and-forget jobs, workflows for multi-step processes that must not lose progress.

## Add the bindings

Both are declared in `ploy.yaml`. The key is the binding name in `env`, the value is the resource name.

```yaml
kind: worker
build: pnpm build
out: dist
queue:
  TASKS: tasks
workflow:
  ORDER_FLOW: order_processing
```

Resources belong to your organization and are matched by name, so two projects that bind the same queue name share the same queue.

## Queues

Send a message from any request and return right away. Your worker's `message` handler receives it, along with the attempt number.

```ts
await env.TASKS.send({ task: "process-order", orderId: "123" });
await env.TASKS.send({ task: "reminder" }, { delaySeconds: 60 });
await env.TASKS.sendBatch([{ payload: { n: 1 } }, { payload: { n: 2 } }]);
```

## Workflows

A workflow is a function made of named steps. Each step's result is saved when it completes, so a step that already finished is not run twice for the same execution.

| Method                            | What it does                                            |
| --------------------------------- | ------------------------------------------------------- |
| `env.ORDER_FLOW.trigger(input)`   | Starts an execution and returns its `executionId`       |
| `env.ORDER_FLOW.getExecution(id)` | Returns status, input, output, and error message        |
| `env.ORDER_FLOW.cancel(id)`       | Cancels a running execution                             |
| `step.run(name, fn, { retries })` | Runs a step, retrying failures with exponential backoff |
| `step.sleep(ms)`                  | Pauses the workflow between steps                       |

## See it in the dashboard

Each project gets **Queues** and **Workflows** pages: queue messages with their status, and every workflow execution with a step-by-step timeline of what ran and where it failed.

---

**[Queues docs →](https://docs.meetploy.com/queues)** | **[Workflows docs →](https://docs.meetploy.com/workflows)**
