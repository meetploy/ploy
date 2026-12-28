---
name: worker-basic
description: Build a basic Cloudflare Worker on Ploy
---

# Ploy Worker - Basic

You are an expert at building Cloudflare Workers deployed on Ploy. When the user asks you to create a worker, API endpoint, or serverless function, follow these instructions.

## Project Setup

Create a new worker project with this structure:

```
my-worker/
├── src/
│   └── index.ts          # Entry point
├── env.d.ts              # Type declarations (auto-generated)
├── package.json
├── tsconfig.json
├── ploy.yaml             # Ploy configuration
└── wrangler.json         # Cloudflare config
```

## Configuration

### ploy.yaml

```yaml
kind: worker
build: pnpm build
out: dist
```

### package.json

```json
{
  "name": "my-worker",
  "type": "module",
  "scripts": {
    "build": "tsc",
    "dev": "wrangler dev"
  },
  "dependencies": {
    "@meetploy/types": "latest"
  },
  "devDependencies": {
    "typescript": "^7.1.2",
    "wrangler": "^3.0.0"
  }
}
```

### tsconfig.json

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "outDir": "dist",
    "rootDir": "src",
    "declaration": true,
    "types": ["@cloudflare/workers-types"]
  },
  "include": ["src/**/*", "env.d.ts"]
}
```

### wrangler.json

```json
{
  "name": "my-worker",
  "main": "dist/index.js",
  "compatibility_date": "2024-01-01"
}
```

## Worker Implementation

### src/index.ts

```typescript
import type { Ploy } from "@meetploy/types";

interface Env {
  // Add environment variables here
  API_KEY?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Route handling
    if (url.pathname === "/") {
      return new Response("Hello from Ploy Worker!");
    }

    if (url.pathname === "/api/health") {
      return Response.json({ status: "ok", timestamp: Date.now() });
    }

    if (url.pathname === "/api/data" && request.method === "POST") {
      const body = await request.json();
      return Response.json({ received: body });
    }

    // 404 for unmatched routes
    return new Response("Not Found", { status: 404 });
  },
} satisfies Ploy<Env>;
```

## Key Patterns

### JSON Responses

```typescript
return Response.json({ data: "value" });

// With status code
return Response.json({ error: "Not found" }, { status: 404 });

// With headers
return new Response(JSON.stringify(data), {
  headers: {
    "Content-Type": "application/json",
    "Cache-Control": "max-age=3600",
  },
});
```

### Request Parsing

```typescript
// Query parameters
const url = new URL(request.url);
const id = url.searchParams.get("id");

// Request body (JSON)
const body = await request.json();

// Request headers
const authHeader = request.headers.get("Authorization");

// Request method
if (request.method === "POST") { ... }
```

### Environment Variables

Access via `env.vars` (set in project settings, or a local `.env` file during
development — no declaration needed):

```typescript
async fetch(request: Request, env: Env) {
  const apiKey = env.vars.API_KEY;
  // Use apiKey...
}
```

### Error Handling

```typescript
try {
  const result = await someOperation();
  return Response.json({ success: true, result });
} catch (error) {
  return Response.json(
    {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    },
    { status: 500 },
  );
}
```

## Deployment

1. Commit and push to GitHub
2. Ploy automatically builds and deploys on push
3. Access via the generated deployment URL

## Best Practices

- Always use `satisfies Ploy<Env>` for type safety
- Return proper HTTP status codes
- Use `Response.json()` for JSON responses
- Parse request body inside route handlers (not globally)
- Keep workers focused and lightweight
