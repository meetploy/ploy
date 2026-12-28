---
name: start-framework
description: Build type-safe APIs with Ploy Start framework
---

# Ploy Start Framework

You are an expert at building type-safe APIs with the Ploy Start framework. When the user asks you to build an API, REST service, or backend with type safety and validation, follow these instructions.

## Overview

Ploy Start is a type-safe, Elysia-style framework for building Cloudflare Workers. It provides:

- Type-safe routing with Zod validation
- Built-in middleware (CORS, logging, auth)
- Database integration with Drizzle ORM
- Queue and workflow handlers
- Automatic OpenAPI documentation

## Project Setup

```
my-api/
├── src/
│   ├── index.ts          # Entry point
│   └── schema.ts         # Database schema (optional)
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
db:
  DB: default
queue:
  TASKS: tasks
workflow:
  ORDER_FLOW: order_processing
```

### package.json

```json
{
  "name": "my-api",
  "type": "module",
  "scripts": {
    "build": "tsc"
  },
  "dependencies": {
    "@meetploy/start": "latest",
    "@meetploy/types": "latest",
    "drizzle-orm": "^0.35.0"
  },
  "devDependencies": {
    "drizzle-kit": "^0.28.0",
    "typescript": "^7.1.2"
  }
}
```

## Basic Example

### src/index.ts

```typescript
import { ploy, z } from "@meetploy/start";

const worker = ploy()
  .get(
    "/",
    {
      response: z.object({
        message: z.string(),
        timestamp: z.number(),
      }),
    },
    async () => {
      return {
        message: "Hello from Ploy Start!",
        timestamp: Date.now(),
      };
    },
  )
  .build();

export default worker;
```

## Complete Example

```typescript
import { ploy, withDrizzle, cors, logger, z } from "@meetploy/start";
import * as schema from "./schema.js";

// Define reusable schemas
const userSchema = z.object({
  id: z.number(),
  name: z.string(),
  email: z.string().email(),
  createdAt: z.string().optional(),
});

const worker = ploy<PloyEnv>()
  // Middleware
  .use(cors())
  .use(logger())

  // Database state
  .state(withDrizzle("DB", schema))

  // OpenAPI documentation
  .openapi({
    path: "/docs",
    info: {
      title: "My API",
      version: "1.0.0",
      description: "A type-safe API built with Ploy Start",
    },
  })

  // Routes
  .get(
    "/",
    {
      response: z.object({
        name: z.string(),
        version: z.string(),
      }),
    },
    async () => {
      return { name: "My API", version: "1.0.0" };
    },
  )

  .get(
    "/users",
    {
      query: z.object({
        limit: z.string().default("10"),
        offset: z.string().default("0"),
      }),
      response: z.object({
        users: z.array(userSchema),
        total: z.number(),
      }),
      summary: "List users",
      tags: ["Users"],
    },
    async (ctx) => {
      const limit = parseInt(ctx.query.limit);
      const offset = parseInt(ctx.query.offset);

      const users = await ctx.state.db
        .select()
        .from(schema.users)
        .limit(limit)
        .offset(offset);

      return { users, total: users.length };
    },
  )

  .get(
    "/users/:id",
    {
      params: z.object({
        id: z.string(),
      }),
      response: z.object({
        user: userSchema.nullable(),
      }),
      summary: "Get user by ID",
      tags: ["Users"],
    },
    async (ctx) => {
      const [user] = await ctx.state.db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, parseInt(ctx.params.id)));

      return { user: user || null };
    },
  )

  .post(
    "/users",
    {
      body: z.object({
        name: z.string().min(1),
        email: z.string().email(),
      }),
      response: z.object({
        success: z.boolean(),
        user: userSchema,
      }),
      summary: "Create user",
      tags: ["Users"],
    },
    async (ctx) => {
      const [user] = await ctx.state.db
        .insert(schema.users)
        .values({
          name: ctx.body.name,
          email: ctx.body.email,
        })
        .returning();

      return { success: true, user };
    },
  )

  .put(
    "/users/:id",
    {
      params: z.object({
        id: z.string(),
      }),
      body: z.object({
        name: z.string().min(1).optional(),
        email: z.string().email().optional(),
      }),
      response: z.object({
        success: z.boolean(),
        user: userSchema,
      }),
      summary: "Update user",
      tags: ["Users"],
    },
    async (ctx) => {
      const [user] = await ctx.state.db
        .update(schema.users)
        .set(ctx.body)
        .where(eq(schema.users.id, parseInt(ctx.params.id)))
        .returning();

      return { success: true, user };
    },
  )

  .delete(
    "/users/:id",
    {
      params: z.object({
        id: z.string(),
      }),
      response: z.object({
        success: z.boolean(),
      }),
      summary: "Delete user",
      tags: ["Users"],
    },
    async (ctx) => {
      await ctx.state.db
        .delete(schema.users)
        .where(eq(schema.users.id, parseInt(ctx.params.id)));

      return { success: true };
    },
  )

  .build();

export default worker;
```

## HTTP Methods

```typescript
.get("/path", config, handler)
.post("/path", config, handler)
.put("/path", config, handler)
.patch("/path", config, handler)
.delete("/path", config, handler)
.options("/path", config, handler)
.head("/path", config, handler)
```

## Route Configuration

```typescript
{
  // Request validation
  params: z.object({ id: z.string() }),           // Path parameters
  query: z.object({ limit: z.string() }),          // Query string
  body: z.object({ name: z.string() }),            // Request body

  // Response validation
  response: z.object({ success: z.boolean() }),

  // OpenAPI metadata
  summary: "Short description",
  description: "Detailed description",
  tags: ["Category"],
  deprecated: false,
}
```

## Route Context

Handlers receive a context object with:

```typescript
interface Context {
  request: Request; // Raw Cloudflare Request
  env: Env; // Environment bindings
  ctx: ExecutionContext; // Cloudflare ExecutionContext
  state: State; // State from .state() calls
  params: Params; // Validated path parameters
  query: Query; // Validated query parameters
  body: Body; // Validated request body

  // Response helpers
  json: (data, status?) => Response;
  text: (data, status?) => Response;
  html: (data, status?) => Response;
  redirect: (url, status?) => Response;
}
```

## Middleware

### Built-in Middleware

```typescript
import { cors, logger, auth, rateLimit } from "@meetploy/start";

const worker = ploy<Env>()
  .use(cors())
  .use(logger())
  .use(auth("Authorization"))
  .use(rateLimit({ maxRequests: 100, windowMs: 60000 }))
  .build();
```

### Custom Middleware

```typescript
.use(async (ctx, next) => {
  const start = Date.now();
  const response = await next();
  const duration = Date.now() - start;
  console.log(`${ctx.request.method} ${ctx.request.url} - ${duration}ms`);
  return response;
})

// Add request ID
.use(async (ctx, next) => {
  const requestId = crypto.randomUUID();
  const response = await next();
  response.headers.set("X-Request-ID", requestId);
  return response;
})
```

## State Management

### Drizzle Database

```typescript
import { withDrizzle } from "@meetploy/start";
import * as schema from "./schema.js";

const worker = ploy<Env>()
  .state(withDrizzle("DB", schema))
  .get("/users", {}, async (ctx) => {
    // ctx.state.db is fully typed
    const users = await ctx.state.db.select().from(schema.users);
    return { users };
  })
  .build();
```

### Custom State

```typescript
.state(async ({ env, request }) => {
  const token = request.headers.get("Authorization");
  const user = token ? await validateToken(token) : null;
  return {
    user,
    requestId: crypto.randomUUID(),
  };
})

// Access in handlers
.get("/me", {}, async (ctx) => {
  if (!ctx.state.user) {
    return ctx.json({ error: "Unauthorized" }, 401);
  }
  return { user: ctx.state.user };
})
```

## OpenAPI Documentation

```typescript
.openapi({
  path: "/docs",           // Where to serve docs
  info: {
    title: "My API",
    version: "1.0.0",
    description: "API description",
    contact: {
      name: "Support",
      email: "support@example.com",
    },
  },
  servers: [
    { url: "https://api.example.com", description: "Production" },
  ],
})
```

- OpenAPI JSON spec available at `/docs`
- Swagger UI at `/docs/ui`

## Queue Handlers

```typescript
import { ploy, z } from "@meetploy/start";

const worker = ploy<PloyEnv>()
  .queue(
    "tasks", // queue name from ploy.yaml (TASKS: tasks), not the binding
    {
      payload: z.object({
        type: z.string(),
        data: z.unknown(),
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
      ctx.ack();
    },
  )
  .build();
```

## Workflow Handlers

```typescript
import { ploy, z } from "@meetploy/start";

const worker = ploy<PloyEnv>()
  .workflow(
    "order_processing",
    {
      input: z.object({
        orderId: z.string(),
        amount: z.number(),
      }),
      output: z.object({
        orderId: z.string(),
        status: z.string(),
      }),
    },
    async (ctx) => {
      ctx.log("Starting", { orderId: ctx.input.orderId });

      const validation = await ctx.step.run("validate", async () => {
        return { valid: true };
      });

      const payment = await ctx.step.run("charge", async () => {
        return { paymentId: `pay_${Date.now()}` };
      });

      await ctx.step.sleep("5s");

      return {
        orderId: ctx.input.orderId,
        status: "completed",
      };
    },
  )
  .build();
```

## Error Handling

```typescript
// Throw errors in handlers
.post("/users", {}, async (ctx) => {
  const existing = await findUser(ctx.body.email);
  if (existing) {
    throw new Error("User already exists");
  }
  // ...
})

// Use response helpers for HTTP errors
.get("/users/:id", {}, async (ctx) => {
  const user = await findUser(ctx.params.id);
  if (!user) {
    return ctx.json({ error: "Not found" }, 404);
  }
  return { user };
})

// Global error handler via middleware
.use(async (ctx, next) => {
  try {
    return await next();
  } catch (error) {
    console.error(error);
    return ctx.json(
      { error: error instanceof Error ? error.message : "Internal error" },
      500
    );
  }
})
```

## Type Inference

Ploy Start provides full type inference:

```typescript
const worker = ploy<Env>()
  .state(async () => ({ timestamp: Date.now() }))
  .get(
    "/users/:id",
    {
      params: z.object({ id: z.string() }),
      query: z.object({ fields: z.string().optional() }),
    },
    async (ctx) => {
      // ctx.params.id is string
      // ctx.query.fields is string | undefined
      // ctx.state.timestamp is number
      // ctx.env has Env type
    },
  );
```

## Best Practices

- Define reusable Zod schemas at the top of the file
- Use `.state()` for database and auth context
- Add OpenAPI metadata for all routes
- Use middleware for cross-cutting concerns
- Keep handlers focused and small
- Return proper HTTP status codes
- Validate all inputs with Zod
- Use tags to organize related endpoints
- Test endpoints with the generated OpenAPI spec
