---
name: workflow
description: Build durable workflows on Ploy
---

# Ploy Workflows

You are an expert at building durable workflows on Ploy. When the user asks you to add workflows, multi-step processes, orchestration, sagas, or long-running tasks to their worker, follow these instructions.

## Project Setup

Add workflow support to a worker project:

```
my-worker/
├── src/
│   └── index.ts          # Entry point with workflow handler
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
workflow:
  ORDER_FLOW: order_processing
```

Multiple workflows:

```yaml
workflow:
  ORDER_FLOW: order_processing
  USER_ONBOARDING: user_onboarding
  DATA_PIPELINE: data_pipeline
```

With expanded configuration (retries, timeout):

```yaml
workflow:
  ORDER_FLOW:
    name: order_processing
    retries: 5          # Retry failed steps up to 5 times (default: 3)
    timeout: 3600       # Workflow timeout in seconds
    step_timeout: 120   # Per-step timeout in seconds
  FAST_FLOW:
    name: quick_task
    retries: 0          # No retries — fail immediately on error
```

### env.d.ts

```typescript
import type { WorkflowBinding } from "@meetploy/types";

declare global {
  interface PloyEnv {
    ORDER_FLOW: WorkflowBinding;
    USER_ONBOARDING?: WorkflowBinding;
  }
}

export {};
```

## Workflow Implementation

### src/index.ts

```typescript
import type { Ploy, WorkflowContext } from "@meetploy/types";

interface OrderInput {
  orderId: string;
  customerId: string;
  items: Array<{ productId: string; quantity: number }>;
  amount: number;
}

interface OrderResult {
  orderId: string;
  paymentId: string;
  trackingNumber: string;
  completedAt: string;
}

export default {
  async fetch(request: Request, env: PloyEnv): Promise<Response> {
    const url = new URL(request.url);

    // Trigger workflow
    if (url.pathname === "/trigger" && request.method === "POST") {
      const body = await request.json();
      const { executionId } = await env.ORDER_FLOW.trigger(body);
      return Response.json({ success: true, executionId });
    }

    // Get execution status
    if (url.pathname.startsWith("/status/")) {
      const executionId = url.pathname.split("/status/")[1];
      const execution = await env.ORDER_FLOW.getExecution(executionId);
      return Response.json(execution);
    }

    // Cancel execution
    if (url.pathname.startsWith("/cancel/") && request.method === "POST") {
      const executionId = url.pathname.split("/cancel/")[1];
      await env.ORDER_FLOW.cancel(executionId);
      return Response.json({ success: true, cancelled: true });
    }

    // List executions
    if (url.pathname === "/executions") {
      const executions = await env.ORDER_FLOW.listExecutions();
      return Response.json({ executions });
    }

    return new Response("Workflow Example");
  },

  workflows: {
    order_processing: {
      handler: async ({
        input,
        step,
        log,
      }: WorkflowContext<PloyEnv, OrderInput>): Promise<OrderResult> => {
        log("Starting order processing", { orderId: input.orderId });

        // Step 1: Validate order
        const validation = await step.run("validate", async () => {
          if (!input.orderId) throw new Error("Missing orderId");
          if (!input.items?.length) throw new Error("Empty order");
          if (input.amount <= 0) throw new Error("Invalid amount");

          return {
            valid: true,
            orderId: input.orderId,
            itemCount: input.items.length,
          };
        });

        log("Order validated", validation);

        // Step 2: Check inventory
        const inventory = await step.run("check-inventory", async () => {
          // Simulate inventory check
          const available = input.items.every(() => Math.random() > 0.1);
          if (!available) throw new Error("Some items out of stock");

          return { available: true, reservedAt: Date.now() };
        });

        // Step 3: Process payment with retries
        let payment: { status: string; paymentId: string } | undefined;

        for (let attempt = 0; attempt < 3; attempt++) {
          payment = await step.run(`payment-attempt-${attempt}`, async () => {
            // Simulate payment processing
            const success = attempt >= 1 || Math.random() > 0.3;

            return {
              status: success ? "paid" : "retry",
              paymentId: success ? `pay_${Date.now()}` : "",
            };
          });

          if (payment.status === "paid") {
            log("Payment successful", { paymentId: payment.paymentId });
            break;
          }

          log(`Payment attempt ${attempt + 1} failed, retrying...`);
          await step.sleep(1000 * (attempt + 1)); // Exponential backoff
        }

        if (!payment || payment.status !== "paid") {
          throw new Error("Payment failed after 3 attempts");
        }

        // Step 4: Create shipment
        const shipment = await step.run("create-shipment", async () => {
          return {
            trackingNumber: `TRACK_${Date.now()}`,
            carrier: "FastShip",
            estimatedDelivery: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
          };
        });

        log("Shipment created", shipment);

        // Step 5: Send notifications (parallel)
        await Promise.all([
          step.run("send-confirmation-email", async () => {
            // Send email
            return { sent: true, email: "confirmation" };
          }),
          step.run("send-sms-notification", async () => {
            // Send SMS
            return { sent: true, sms: "order-confirmed" };
          }),
        ]);

        // Step 6: Schedule follow-up
        await step.sleep(24 * 60 * 60 * 1000); // Wait 24 hours

        await step.run("send-followup", async () => {
          // Send follow-up email
          return { sent: true, type: "followup" };
        });

        const result: OrderResult = {
          orderId: input.orderId,
          paymentId: payment.paymentId,
          trackingNumber: shipment.trackingNumber,
          completedAt: new Date().toISOString(),
        };

        log("Order processing completed", result);
        return result;
      },

      // Optional: Handle workflow-level errors
      onError: async (error, { env }) => {
        console.error("Order workflow failed:", error.message);
        // Clean up resources, send alerts, etc.
      },
    },
  },
} satisfies Ploy<PloyEnv>;
```

## Workflow API

### Triggering Workflows

```typescript
// Basic trigger
const { executionId } = await env.ORDER_FLOW.trigger({
  orderId: "123",
  amount: 99.99,
});

// With idempotency key (prevents duplicate executions)
const { executionId } = await env.ORDER_FLOW.trigger(input, {
  idempotencyKey: `order-${orderId}`,
});
```

### Checking Execution Status

```typescript
const execution = await env.ORDER_FLOW.getExecution(executionId);

// execution object
{
  id: "exec_123",
  status: "running" | "completed" | "failed" | "cancelled",
  startedAt: "2024-01-01T00:00:00Z",
  completedAt?: "2024-01-01T00:05:00Z",
  result?: { ... },  // Final return value
  error?: "Error message",
}
```

### Listing Executions

```typescript
const { executions } = await env.ORDER_FLOW.listExecutions({
  status: "running", // Optional filter
  limit: 100,
});
```

### Cancelling Executions

```typescript
await env.ORDER_FLOW.cancel(executionId);
```

## Step API

### step.run()

Execute a step. Steps are durable - they only run once even if the workflow restarts. Failed steps are automatically retried up to 3 times by default (configurable in `ploy.yaml` or per-step).

```typescript
const result = await step.run("step-name", async () => {
  // Your logic here
  return { data: "value" };
});

// With per-step retry override
const result = await step.run("flaky-api-call", async () => {
  return await callExternalAPI();
}, { retries: 10 }); // Override: retry up to 10 times
```

### step.sleep()

Pause workflow for a duration. Durable - survives restarts.

```typescript
// Milliseconds
await step.sleep(5000);

// Duration string (with Ploy Start)
await step.sleep("1h");
await step.sleep("30m");
await step.sleep("24h");
```

### step.waitForEvent()

Wait for an external event.

```typescript
const event = await step.waitForEvent("payment-confirmed", {
  timeout: 60000, // 1 minute
});
```

## Workflow Patterns

### Saga Pattern (Compensating Transactions)

```typescript
order_processing: {
  handler: async ({ input, step }) => {
    const compensations: Array<() => Promise<void>> = [];

    try {
      // Reserve inventory
      const reservation = await step.run("reserve-inventory", async () => {
        // Reserve items
        return { reservationId: "res_123" };
      });
      compensations.push(async () => {
        await step.run("cancel-reservation", async () => {
          // Cancel reservation
        });
      });

      // Charge payment
      const payment = await step.run("charge-payment", async () => {
        // Process payment
        return { paymentId: "pay_123" };
      });
      compensations.push(async () => {
        await step.run("refund-payment", async () => {
          // Refund payment
        });
      });

      // Create shipment
      await step.run("create-shipment", async () => {
        // Create shipment
      });

      return { success: true };

    } catch (error) {
      // Compensate in reverse order
      for (const compensate of compensations.reverse()) {
        await compensate();
      }
      throw error;
    }
  },
}
```

### Fan-out/Fan-in Pattern

```typescript
data_pipeline: {
  handler: async ({ input, step }) => {
    // Fan-out: Process items in parallel
    const results = await Promise.all(
      input.items.map((item, index) =>
        step.run(`process-item-${index}`, async () => {
          return await processItem(item);
        })
      )
    );

    // Fan-in: Aggregate results
    const summary = await step.run("aggregate", async () => {
      return {
        total: results.length,
        successful: results.filter((r) => r.success).length,
      };
    });

    return summary;
  },
}
```

### Polling Pattern

```typescript
wait_for_external: {
  handler: async ({ input, step }) => {
    let status: string;
    let attempts = 0;
    const maxAttempts = 10;

    do {
      status = await step.run(`check-status-${attempts}`, async () => {
        const response = await fetch(`https://api.example.com/status/${input.id}`);
        const data = await response.json();
        return data.status;
      });

      if (status !== "completed") {
        await step.sleep(5000); // Wait 5 seconds
        attempts++;
      }
    } while (status !== "completed" && attempts < maxAttempts);

    if (status !== "completed") {
      throw new Error("Timeout waiting for completion");
    }

    return { status };
  },
}
```

## Using with Ploy Start

```typescript
import { ploy, z } from "@meetploy/start";

const worker = ploy<PloyEnv>()
  .post(
    "/trigger",
    {
      body: z.object({
        orderId: z.string(),
        amount: z.number(),
      }),
      response: z.object({
        success: z.boolean(),
        executionId: z.string(),
      }),
    },
    async (ctx) => {
      const { executionId } = await ctx.env.ORDER_FLOW.trigger(ctx.body);
      return { success: true, executionId };
    }
  )

  .workflow(
    "order_processing",
    {
      input: z.object({
        orderId: z.string(),
        amount: z.number(),
      }),
      output: z.object({
        orderId: z.string(),
        paymentId: z.string(),
        completedAt: z.string(),
      }),
    },
    async (ctx) => {
      ctx.log("Processing order", { orderId: ctx.input.orderId });

      // Validate
      const validation = await ctx.step.run("validate", async () => {
        if (ctx.input.amount <= 0) throw new Error("Invalid amount");
        return { valid: true };
      });

      // Process payment
      const payment = await ctx.step.run("charge", async () => {
        return { paymentId: `pay_${Date.now()}` };
      });

      // Wait before follow-up
      await ctx.step.sleep("24h");

      await ctx.step.run("followup", async () => {
        // Send follow-up email
      });

      return {
        orderId: ctx.input.orderId,
        paymentId: payment.paymentId,
        completedAt: new Date().toISOString(),
      };
    }
  )

  .build();

export default worker;
```

## Error Handling

### onError Hook

Each workflow definition supports an optional `onError` callback that runs when the workflow handler throws. This is useful for cleanup, alerting, or releasing locks.

```typescript
workflows: {
  order_processing: {
    handler: async ({ input, step, env }) => {
      // ... workflow logic
    },
    onError: async (error, { input, env }) => {
      console.error("Workflow failed:", error.message);
      // Release locks, send alerts, clean up resources, etc.
    },
  },
}
```

The `onError` hook receives the thrown error and the workflow context (`input`, `env`, `step`). It runs **before** the workflow is marked as failed in the system. If `onError` itself throws, the error is logged but does not affect the workflow failure.

## Best Practices

- Use descriptive step names for debugging
- Keep steps small and focused
- Use step.sleep() instead of setTimeout for durable delays
- Implement compensating transactions for rollback scenarios
- Add logging at key points using the log() function
- Handle errors at the step level when possible
- Use idempotency keys to prevent duplicate executions
- Consider timeouts for external dependencies
- Test workflows with various failure scenarios
