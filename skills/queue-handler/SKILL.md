---
name: queue-handler
description: Add message queues to Ploy workers
---

# Ploy Queue Handler

You are an expert at building Ploy workers with message queue support. When the user asks you to add background jobs, message queues, async processing, or task queues to their worker, follow these instructions.

## Project Setup

Add queue support to a worker project:

```
my-worker/
├── src/
│   └── index.ts          # Entry point with queue handler
├── env.d.ts
├── package.json
├── tsconfig.json
├── ploy.yaml
└── wrangler.json
```

## Configuration

### ploy.yaml

```yaml
kind: worker
build: pnpm build
out: dist
queue:
  TASKS: tasks
```

Multiple queues:

```yaml
queue:
  TASKS: tasks
  EMAILS: emails
  NOTIFICATIONS: notifications
```

### env.d.ts

```typescript
import type { QueueBinding } from "@meetploy/types";

declare global {
  interface PloyEnv {
    TASKS: QueueBinding;
    EMAILS?: QueueBinding;
  }
}

export {};
```

## Queue Implementation

### src/index.ts

```typescript
import type { Ploy, QueueMessageEvent } from "@meetploy/types";

interface TaskPayload {
  type: string;
  data: unknown;
  timestamp: number;
}

export default {
  async fetch(request: Request, env: PloyEnv): Promise<Response> {
    const url = new URL(request.url);

    // Send single message
    if (url.pathname === "/send") {
      const { messageId } = await env.TASKS.send({
        type: "process-order",
        data: { orderId: "123" },
        timestamp: Date.now(),
      });
      return Response.json({ success: true, messageId });
    }

    // Send delayed message
    if (url.pathname === "/send-delayed") {
      const { messageId } = await env.TASKS.send(
        { type: "reminder", data: { userId: "456" }, timestamp: Date.now() },
        { delaySeconds: 60 }, // Process after 60 seconds
      );
      return Response.json({ success: true, messageId, delay: 60 });
    }

    // Send batch of messages
    if (url.pathname === "/send-batch") {
      const { messageIds } = await env.TASKS.sendBatch([
        { payload: { type: "task-1", data: {}, timestamp: Date.now() } },
        { payload: { type: "task-2", data: {}, timestamp: Date.now() } },
        {
          payload: { type: "task-3", data: {}, timestamp: Date.now() },
          delaySeconds: 30,
        },
      ]);
      return Response.json({ success: true, messageIds });
    }

    // Send to different queues
    if (url.pathname === "/send-email") {
      const { messageId } = await env.EMAILS!.send({
        to: "user@example.com",
        subject: "Welcome",
        body: "Hello!",
      });
      return Response.json({ success: true, messageId, queue: "emails" });
    }

    return new Response("Queue Example");
  },

  // Handle incoming queue messages
  async message(event: QueueMessageEvent<TaskPayload>): Promise<void> {
    console.log("Processing message:", {
      id: event.id,
      queue: event.queueName,
      attempt: event.attempt,
      payload: event.payload,
    });

    try {
      const { type, data } = event.payload;

      switch (type) {
        case "process-order":
          await processOrder(data);
          break;
        case "reminder":
          await sendReminder(data);
          break;
        case "task-1":
        case "task-2":
        case "task-3":
          await processTask(data);
          break;
        default:
          console.warn("Unknown task type:", type);
      }

      // Message is automatically acknowledged on successful return
    } catch (error) {
      console.error("Error processing message:", error);
      // Message will be retried based on queue configuration
      throw error;
    }
  },
} satisfies Ploy<PloyEnv>;

async function processOrder(data: unknown) {
  console.log("Processing order:", data);
}

async function sendReminder(data: unknown) {
  console.log("Sending reminder:", data);
}

async function processTask(data: unknown) {
  console.log("Processing task:", data);
}
```

## Queue Message API

### Sending Messages

```typescript
// Send single message
const { messageId } = await env.TASKS.send(payload);

// Send with delay (seconds)
const { messageId } = await env.TASKS.send(payload, {
  delaySeconds: 60, // 1 minute
});

// Send with content type
const { messageId } = await env.TASKS.send(payload, {
  contentType: "application/json",
});

// Send batch
const { messageIds } = await env.TASKS.sendBatch([
  { payload: data1 },
  { payload: data2, delaySeconds: 30 },
  { payload: data3 },
]);
```

### Message Event Properties

```typescript
interface QueueMessageEvent<T = unknown> {
  id: string; // Unique message ID
  queueName: string; // Name of the queue
  payload: T; // Message payload
  attempt: number; // Retry attempt number (starts at 1)
  timestamp: Date; // When message was sent
}
```

## Advanced Patterns

### Message with Metadata

```typescript
interface QueueMessage<T> {
  id: string;
  type: string;
  payload: T;
  metadata: {
    correlationId: string;
    timestamp: number;
    source: string;
  };
}

// Sending
await env.TASKS.send({
  id: crypto.randomUUID(),
  type: "user.created",
  payload: { userId: "123", email: "user@example.com" },
  metadata: {
    correlationId: requestId,
    timestamp: Date.now(),
    source: "api",
  },
});

// Receiving
async message(event: QueueMessageEvent<QueueMessage<unknown>>) {
  const { type, payload, metadata } = event.payload;
  console.log(`Processing ${type} from ${metadata.source}`);
}
```

### Retry Logic

A thrown error retries the message with the queue's backoff (1 s, 2 s, 4 s… up
to 60 s) and dead-letters it after the queue's Max attempts (3), raising an
error alert. Return a `QueueMessageResult` to choose the outcome instead:

```typescript
import type { QueueMessageEvent, QueueMessageResult } from "@meetploy/types";

async message(event: QueueMessageEvent): Promise<QueueMessageResult | void> {
  if (!isValid(event.payload)) {
    // Dead-letter now with this reason as the last error; raises an error alert
    return { action: "deadLetter", reason: "Invalid payload" };
  }
  if (!(await isUpstreamReady())) {
    // Redeliver after 30 s instead of the backoff (max 12 h). Still counts as
    // an attempt, so the last attempt dead-letters the message.
    return { action: "retry", delayMs: 30_000, reason: "Upstream not ready" };
  }
  await processMessage(event.payload); // throws → retried with backoff
}
```

### Fan-out Pattern

```typescript
// Dispatch to multiple queues
async fetch(request: Request, env: PloyEnv) {
  const body = await request.json();

  await Promise.all([
    env.TASKS.send({ type: "process", data: body }),
    env.EMAILS.send({ type: "notify", data: body }),
    env.NOTIFICATIONS.send({ type: "push", data: body }),
  ]);

  return Response.json({ success: true });
}
```

### Priority Queues

```yaml
# ploy.yaml
queue:
  HIGH_PRIORITY: high-priority-tasks
  LOW_PRIORITY: low-priority-tasks
```

```typescript
async fetch(request: Request, env: PloyEnv) {
  const { priority, task } = await request.json();

  if (priority === "high") {
    await env.HIGH_PRIORITY.send(task);
  } else {
    await env.LOW_PRIORITY.send(task);
  }

  return Response.json({ success: true });
}
```

### Scheduled Tasks

```typescript
// Send message to be processed at specific time
const targetTime = new Date("2024-12-25T00:00:00Z");
const delaySeconds = Math.floor((targetTime.getTime() - Date.now()) / 1000);

if (delaySeconds > 0) {
  await env.TASKS.send({ type: "scheduled-task", data: {} }, { delaySeconds });
}
```

## Using with Ploy Start

```typescript
import { ploy, z } from "@meetploy/start";

const worker = ploy<PloyEnv>()
  .post(
    "/send",
    {
      body: z.object({
        type: z.string(),
        data: z.unknown(),
      }),
      response: z.object({
        success: z.boolean(),
        messageId: z.string(),
      }),
    },
    async (ctx) => {
      const { messageId } = await ctx.env.TASKS.send({
        ...ctx.body,
        timestamp: Date.now(),
      });
      return { success: true, messageId };
    },
  )

  .queue(
    "tasks", // queue name from ploy.yaml (TASKS: tasks), not the binding
    {
      payload: z.object({
        type: z.string(),
        data: z.unknown(),
        timestamp: z.number(),
      }),
    },
    async (ctx) => {
      console.log("Processing:", ctx.message.payload.type);

      // Throwing retries the message with the queue's backoff and
      // dead-letters it after the queue's Max attempts.
      if (!isValid(ctx.message.payload)) {
        ctx.deadLetter("Invalid payload"); // dead-letter now and alert
        return;
      }
      if (!(await isUpstreamReady())) {
        ctx.retry(30_000); // redeliver in 30 s (max 12 h), counts as an attempt
        return;
      }
      await processTask(ctx.message.payload);
      ctx.ack(); // Acknowledge message
    },
  )

  .build();

export default worker;
```

## Best Practices

- Always include a message type for routing
- Add timestamps for debugging and ordering
- Handle errors gracefully with proper retry logic
- Use batching for high-volume scenarios
- Set appropriate delays for scheduled tasks
- Log message processing for debugging
- Use correlation IDs to trace requests across queues
- Keep message payloads small (serialize large data separately)
- Implement dead letter queue handling for failed messages
