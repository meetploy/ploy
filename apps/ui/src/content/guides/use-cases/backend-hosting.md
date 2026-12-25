---
section: "use-cases"
slug: "backend-hosting"
order: 4
title: "Backend hosting for TypeScript APIs"
label: "Backend hosting"
metaTitle: "Backend hosting for TypeScript APIs with a database"
description: "Host a TypeScript REST API with a SQL database, input checks, queues, and cron. Complete example to copy, plus when a Node.js server host is the better choice."
answer: "Ploy hosts backends written in TypeScript or JavaScript as functions: each request calls your fetch handler, and nothing runs in between. The API, its SQL database, queues, and cron jobs are one project with one price. It does not run Express servers, Docker images, or other languages."
updated: "2026-12-25"
project: "products-api"
docs:
  - label: "Workers"
    href: "https://docs.meetploy.com/workers"
  - label: "Databases"
    href: "https://docs.meetploy.com/databases"
  - label: "Ploy Start: typed routes and OpenAPI"
    href: "https://docs.meetploy.com/start"
related:
  - label: "Serverless hosting explained"
    href: "/learn/serverless-hosting"
  - label: "Host an MCP server"
    href: "/use-cases/mcp-server"
  - label: "Workers on Ploy"
    href: "/features/workers"
  - label: "Ploy vs Render"
    href: "/compare/render"
---

## A REST API to copy

This API lists and creates products, checks the input, and stores it in SQL. Create a folder with these files.

`package.json`:

```json
{
  "name": "products-api",
  "private": true,
  "type": "module",
  "main": "src/index.ts",
  "scripts": {
    "dev": "ploy dev",
    "build": "ploy build"
  },
  "dependencies": {
    "zod": "^4.0.0"
  },
  "devDependencies": {
    "@meetploy/cli": "latest",
    "@meetploy/types": "latest"
  }
}
```

`ploy.yaml`:

```yaml
kind: dynamic
build: npm run build
out: dist
db:
  DB: products_api
```

`migrations/001_create_products.sql`:

```sql
CREATE TABLE products (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	price_cents INTEGER NOT NULL
);
```

`src/index.ts`:

```ts
import { z } from "zod";

import type { Database } from "@meetploy/types";

interface Env {
  DB: Database;
}

const productInput = z.object({
  name: z.string().min(1).max(200),
  priceCents: z.number().int().nonnegative(),
});

export default {
  async fetch(request: Request, env: Env) {
    const { pathname } = new URL(request.url);

    if (pathname === "/products" && request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT id, name, price_cents AS priceCents FROM products ORDER BY id",
      ).all();
      return Response.json({ products: results });
    }

    if (pathname === "/products" && request.method === "POST") {
      const input = productInput.safeParse(
        await request.json().catch(() => null),
      );
      if (!input.success) {
        return Response.json({ error: input.error.issues }, { status: 400 });
      }
      const product = await env.DB.prepare(
        "INSERT INTO products (name, price_cents) VALUES (?, ?) RETURNING id, name, price_cents AS priceCents",
      )
        .bind(input.data.name, input.data.priceCents)
        .first();
      return Response.json({ product }, { status: 201 });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
};
```

Run it:

```bash
printf 'node_modules\ndist\n.ploy\n.env\n' > .gitignore
npm install
npm run dev
```

And call it from a second terminal:

```bash
curl -X POST http://localhost:8787/products -H "Content-Type: application/json" -d '{"name":"Lamp","priceCents":4900}'
curl http://localhost:8787/products
```

Anyone can call this API once it is online. Before you store real data, check a token in the `Authorization` header, or add [sign-in](/features/auth).

<!-- deploy -->

## What the backend can use

| Need                    | In `ploy.yaml` | Read more                              |
| ----------------------- | -------------- | -------------------------------------- |
| SQL database            | `db`           | [Databases](/features/database)        |
| Work after the response | `queue`        | [Queues](/features/queues)             |
| Work on a schedule      | `cron`         | [Cron](/features/cron)                 |
| Jobs with several steps | `workflow`     | [Workflows](/features/workflows)       |
| Uploaded files          | `fs`           | [File storage](/features/file-storage) |
| User accounts           | `auth`         | [Sign-in](/features/auth)              |

## Function host or server host?

The first question for a backend is whether it must run all the time.

|                                            | Function host, such as Ploy                   | Server host, such as Render, Railway, or Fly.io                          |
| ------------------------------------------ | --------------------------------------------- | ------------------------------------------------------------------------ |
| Runs                                       | When a request, message, or schedule arrives  | All the time, or until it sleeps                                         |
| Your code                                  | A `fetch` handler in TypeScript or JavaScript | Any language, Express, Django, or a Docker image                         |
| Background work                            | Queues and schedules of the platform          | Your own processes and libraries                                         |
| Memory between requests                    | None you can rely on                          | Yes                                                                      |
| Smallest price for an app that stays awake | Ploy Pro, $10 per month, database included    | Render: $7 for a web service and $6 for Postgres. Railway: usage from $5 |

Prices are from the providers' pricing pages on December 25, 2026: [Render](https://render.com/pricing), [Railway](https://railway.com/pricing).

**Choose a server host** if you already have an Express, Fastify, or NestJS app that you do not want to change, if you need Postgres or another language, or if a request works for many minutes. **Choose a function host** for a new API in TypeScript, for webhooks, and for backends that are quiet most of the day.

## FAQ

### Can I deploy an Express app to Ploy?

Not as it is. Express starts a server that listens on a port, and Ploy calls a function instead. Routers that are built on web-standard requests, such as Hono, work, and so does the built-in Ploy Start framework.

### Does a Ploy backend support webhooks?

Yes. Every deployment has a public HTTPS address, so a route can receive webhooks. Put the event into a queue and answer at once, so that the sender does not time out.

### Is a backend on Ploy fast after a quiet time?

The first request after a quiet time has to load your code, so it is slower than the next ones. If you need the same response time for every request, use a server that never sleeps.
