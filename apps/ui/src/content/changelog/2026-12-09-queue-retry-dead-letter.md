---
id: "8"
slug: "queue-retry-dead-letter"
date: "2026-12-09"
title: "Choose When Queue Messages Retry"
summary: "Queue handlers can now retry a message after a delay they pick, up to 12 hours, or dead-letter it right away with a reason. ctx.retry(delayMs) and ctx.deadLetter(reason) in Ploy Start now do exactly that."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

A queue handler that hit a rate limit or a message it could never process had one tool: throw, and let the message retry on the queue's backoff until its attempts ran out. In Ploy Start, `ctx.retry(delayMs)` ignored its delay and `ctx.deadLetter()` only logged and dropped the message. Handlers can now **choose what happens to a message**.

## Retry later, or dead-letter now

```typescript
import { ploy, z } from "@meetploy/start";

export default ploy()
  .queue("orders", { payload: z.object({ id: z.string() }) }, async (ctx) => {
    if (!(await isValidOrder(ctx.message.payload.id))) {
      ctx.deadLetter("Unknown order"); // dead-lettered now, error alert raised
      return;
    }
    if (await isRateLimited()) {
      ctx.retry(30_000); // redelivered in 30 seconds
      return;
    }
    await fulfil(ctx.message.payload.id);
  })
  .build();
```

| Call                     | What happens                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.retry(delayMs)`     | The message is delivered again after `delayMs` instead of the backoff, at most 12 hours later. The attempt counts toward Max attempts |
| `ctx.retry()`            | The message is retried on the queue's backoff, as before                                                                              |
| `ctx.deadLetter(reason)` | The message is dead-lettered right away with `reason` as its last error, and raises an error alert like any dead-lettered message     |

Handlers written without Ploy Start get the same control by returning `{ action: "retry", delayMs }` or `{ action: "deadLetter", reason }` from `message`. Thrown errors behave as before, and `ploy dev` follows the same rules locally.

---

**[Queue retries docs →](https://docs.meetploy.com/queues#retries-and-dead-letters)** | **[Ploy Start queues →](https://docs.meetploy.com/start/queues)**
