---
section: "use-cases"
slug: "mcp-server"
order: 3
title: "Host an MCP server in TypeScript"
label: "MCP server hosting"
metaTitle: "Host an MCP server: TypeScript example with a database"
description: "Build and host a remote MCP server with the official TypeScript SDK: two tools, a SQL database, and a token check in one Next.js route you can copy."
answer: "To host an MCP server, serve the protocol over HTTP on a public address and check a token on every request. On Ploy that is one Next.js route: the official TypeScript SDK answers the protocol, and a built-in SQL database stores what the tools save. The example below has two tools and runs locally with npm run dev."
updated: "2026-12-25"
project: "notes-mcp"
docs:
  - label: "Next.js on Ploy"
    href: "https://docs.meetploy.com/nextjs"
  - label: "Environment variables"
    href: "https://docs.meetploy.com/platform/env-vars"
  - label: "Databases"
    href: "https://docs.meetploy.com/databases"
related:
  - label: "Deploy an AI agent"
    href: "/use-cases/ai-agents"
  - label: "Deploy with a coding agent"
    href: "/use-cases/coding-agents"
  - label: "Backend hosting"
    href: "/use-cases/backend-hosting"
  - label: "Pricing"
    href: "/pricing"
---

## Create the project

```bash
npx @meetploy/cli init notes-mcp -t nextjs
cd notes-mcp
npm install
npm install @meetploy/nextjs @modelcontextprotocol/sdk@1 zod@4
```

Add a database in `ploy.yaml`:

```yaml
kind: nextjs
db:
  DB: notes_mcp
```

And its table in `migrations/001_create_notes.sql`:

```sql
CREATE TABLE notes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	text TEXT NOT NULL
);
```

Replace `next.config.mjs`, so that the database also exists on your machine:

```js
import { initPloyForDev } from "@meetploy/nextjs";

if (process.env.NODE_ENV === "development") {
  await initPloyForDev();
}

/** @type {import("next").NextConfig} */
const nextConfig = {
  output: "standalone",
};

export default nextConfig;
```

Generate the types and set a token for local use:

```bash
npx ploy types
echo "MCP_TOKEN=local-secret" >> .env
```

## Write the server

The whole server is `app/mcp/route.ts`:

```ts
import { getPloyContext } from "@meetploy/nextjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

function createServer() {
  const { env } = getPloyContext();
  const server = new McpServer({ name: "notes", version: "1.0.0" });

  server.registerTool(
    "add_note",
    { description: "Save a note", inputSchema: { text: z.string().max(2000) } },
    async ({ text }) => {
      await env.DB.prepare("INSERT INTO notes (text) VALUES (?)")
        .bind(text)
        .run();
      return { content: [{ type: "text", text: "Saved" }] };
    },
  );

  server.registerTool(
    "list_notes",
    { description: "List the latest notes", inputSchema: {} },
    async () => {
      const { results } = await env.DB.prepare(
        "SELECT id, text FROM notes ORDER BY id DESC LIMIT 20",
      ).all();
      return { content: [{ type: "text", text: JSON.stringify(results) }] };
    },
  );

  return server;
}

export async function POST(request: Request) {
  const token = process.env.MCP_TOKEN;
  if (!token || request.headers.get("Authorization") !== `Bearer ${token}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await createServer().connect(transport);
  return transport.handleRequest(request);
}
```

The server keeps no session in memory. Every request creates a fresh one, which is what lets it scale to zero when nobody uses it.

## Try it

Start it with `npm run dev`, then ask for the list of tools in a second terminal:

```bash
curl http://localhost:3000/mcp \
  -H "Authorization: Bearer local-secret" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The answer names `add_note` and `list_notes`.

<!-- deploy -->

The deployed server needs its own token. Create one and store it after `project create` and before `push`:

```bash
openssl rand -hex 32 | tr -d '\n' > ../notes-mcp-token.txt
npx @meetploy/cli api project env set <project-id> MCP_TOKEN --stdin < ../notes-mcp-token.txt
```

If you have already pushed, deploy once more with `npx @meetploy/cli api project deploy <project-id> main`. The token file is outside the project folder, so it cannot end up in git.

## Connect a client

Any client that supports remote servers with a header works. In Claude Code:

```bash
claude mcp add --transport http notes https://<your-address>/mcp --header "Authorization: Bearer <token>"
```

## Before you share it

- **One token means one user.** Everyone with the token sees the same notes. For a public server with accounts, the MCP specification uses OAuth, which this example does not contain.
- **Clients that offer only OAuth cannot connect** to a server with a fixed token.
- **Treat tool input as untrusted.** The example limits the length of a note and passes it to SQL through `bind`.
- **No messages from the server.** Without a session, the server answers requests and cannot send notifications on its own.
- **CPU time per request** is 1 second on the Free plan and 30 seconds on Pro. Waiting for a database or another API does not count.

## FAQ

### Where can I host an MCP server?

On any host that runs a web server and gives it an HTTPS address. A serverless host suits MCP servers that are used now and then, because nothing runs in between. A server that needs local files, a browser, or Python packages belongs in a container.

### What is the difference between a local and a remote MCP server?

A local server runs on the user's machine and talks over standard input and output. A remote server runs on the internet and talks HTTP, so many people and web clients can use it without installing anything.

### Do I need Next.js for an MCP server?

No, the protocol only needs an HTTP endpoint. Next.js is used here because its bundler handles the MCP SDK well during local development, and it leaves room for a website next to the server.
