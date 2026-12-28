---
section: "use-cases"
slug: "ai-agents"
order: 5
title: "How to deploy an AI agent that survives failures"
label: "AI agent hosting"
metaTitle: "How to deploy an AI agent: durable TypeScript example"
description: "Deploy an AI agent whose every model and tool call is saved, so a crash does not start it over. Complete TypeScript example with a tool, database, and API."
answer: "To deploy an AI agent, run its loop as a durable workflow and not inside a web request. Each model call and each tool call becomes a saved step, so a failure repeats one step and not the whole run. The example below is one TypeScript file with an API, a tool that reads a SQL database, and the agent loop."
updated: "2026-12-25"
project: "support-agent"
docs:
  - label: "Workflows"
    href: "https://docs.meetploy.com/workflows"
  - label: "AI gateway"
    href: "https://docs.meetploy.com/ai"
  - label: "Agent SDK"
    href: "https://docs.meetploy.com/agent-sdk"
related:
  - label: "Host an MCP server"
    href: "/use-cases/mcp-server"
  - label: "Workflows on Ploy"
    href: "/features/workflows"
  - label: "AI gateway on Ploy"
    href: "/features/ai"
  - label: "Sandboxes for agent code"
    href: "/features/sandboxes"
---

## Why not a normal web request?

An agent asks a model, runs a tool, asks again, and so on. That can take minutes. In a web request, the connection can break, and the work is lost along with the money for the model calls. A workflow has three advantages:

- The caller gets an id at once and asks for the result later.
- A finished step is stored. After a crash the run continues with the next step.
- A step that fails is tried again up to 3 times, with a growing wait in between.

## Write the files

Make a folder with these files.

`package.json`:

```json
{
  "name": "support-agent",
  "private": true,
  "type": "module",
  "main": "src/index.ts",
  "scripts": {
    "dev": "ploy dev",
    "build": "ploy build"
  },
  "devDependencies": {
    "@meetploy/cli": "latest",
    "@meetploy/types": "latest"
  }
}
```

`ploy.yaml` switches on the AI gateway and declares the database and the workflow:

```yaml
kind: dynamic
build: npm run build
out: dist
ai: true
db:
  DB: support_agent
workflow:
  AGENT: support_agent
```

Some data for the tool, in `migrations/001_create_orders.sql`:

```sql
CREATE TABLE orders (
	id TEXT PRIMARY KEY,
	status TEXT NOT NULL
);
INSERT INTO orders (id, status) VALUES ('A-100', 'shipped'), ('A-101', 'waiting for payment');
```

The agent, in `src/index.ts`:

```ts
import type {
  Database,
  WorkflowBinding,
  WorkflowContext,
} from "@meetploy/types";

interface Env {
  AGENT: WorkflowBinding;
  DB: Database;
  PLOY_AI_URL: string;
  PLOY_AI_TOKEN: string;
}

interface ToolCall {
  id: string;
  function: { name: string; arguments: string };
}

interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

const MAX_TURNS = 6;

const tools = [
  {
    type: "function",
    function: {
      name: "get_order",
      description: "Look up the status of an order by its id",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  },
];

async function askModel(env: Env, messages: Message[]) {
  const response = await fetch(`${env.PLOY_AI_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.PLOY_AI_TOKEN}`,
    },
    body: JSON.stringify({ model: "auto", messages, tools }),
  });
  if (!response.ok) {
    throw new Error(`Model call failed with ${response.status}`);
  }
  const data = (await response.json()) as { choices: { message: Message }[] };
  return data.choices[0].message;
}

async function runTool(env: Env, call: ToolCall) {
  if (call.function.name !== "get_order") {
    return `Unknown tool: ${call.function.name}`;
  }
  const { id } = JSON.parse(call.function.arguments) as { id: string };
  const order = await env.DB.prepare("SELECT status FROM orders WHERE id = ?")
    .bind(id)
    .first<{ status: string }>();
  return order ? order.status : "No such order";
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/ask") {
      const { question } = (await request.json()) as { question: string };
      const { executionId } = await env.AGENT.trigger({ question });
      return Response.json({ executionId }, { status: 202 });
    }

    if (request.method === "GET" && url.pathname.startsWith("/runs/")) {
      const run = await env.AGENT.getExecution(url.pathname.slice(6));
      return Response.json(run);
    }

    return new Response("Not found", { status: 404 });
  },

  workflows: {
    support_agent: {
      handler: async ({
        input,
        step,
        env,
      }: WorkflowContext<Env, { question: string }>) => {
        const messages: Message[] = [
          { role: "system", content: "Answer questions about orders." },
          { role: "user", content: input.question },
        ];

        for (let turn = 0; turn < MAX_TURNS; turn++) {
          const reply = await step.run(`model-${turn}`, () =>
            askModel(env, messages),
          );
          messages.push(reply);

          if (!reply.tool_calls?.length) {
            return { answer: reply.content };
          }

          for (const call of reply.tool_calls) {
            const content = await step.run(`tool-${turn}-${call.id}`, () =>
              runTool(env, call),
            );
            messages.push({ role: "tool", tool_call_id: call.id, content });
          }
        }

        return { answer: "Stopped after too many turns." };
      },
    },
  },
};
```

## Run it

```bash
printf 'node_modules\ndist\n.ploy\n.env\n' > .gitignore
npm install
```

Local model calls go through the AI gateway of your Ploy organization, so log in once:

```bash
npx ploy auth login
```

To use another OpenAI-compatible API instead, start the agent with its address and key, and replace the model name `auto` in the code with one that API offers:

```bash
PLOY_DEV_AI_URL=https://api.openai.com/v1 PLOY_DEV_AI_TOKEN=<your key> npm run dev
```

Start the agent with `npm run dev` and ask it something from a second terminal:

```bash
curl -X POST http://localhost:8787/ask -H "Content-Type: application/json" -d '{"question":"Where is order A-100?"}'
curl http://localhost:8787/runs/<executionId>
```

<!-- deploy -->

In production, Ploy sets `PLOY_AI_URL` and `PLOY_AI_TOKEN` itself. The AI gateway is part of the Pro plan, also during the 7 free days, and not of the Free plan. A price for model usage is not published yet.

## Before real users talk to it

- **Limit the loop.** `MAX_TURNS` stops an agent that keeps calling tools. Without a limit, one bad answer can cost a lot of money.
- **Make tools safe to repeat.** A step that ended just before it was saved runs again. Reading an order twice is harmless, but sending a refund twice is not, so give such calls an idempotency key.
- **Protect `/ask`.** The example answers anyone. Check a token or a [signed-in user](/features/auth).
- **Do not run code from the model in your app.** Use an isolated [sandbox](/features/sandboxes).

## When this is the wrong choice

Ploy runs TypeScript and JavaScript. For an agent written in Python, with LangGraph or CrewAI for example, use a container host or the platform of that framework. The same is true if you run your own model, because Ploy has no GPUs. And if your agent only answers one question with one model call, you need no workflow: a normal route that streams the answer is simpler.

## FAQ

### Where should I host an AI agent?

It depends on how long it works and in which language it is written. A short TypeScript agent fits any serverless host. An agent that runs for minutes needs durable steps or a server that keeps running. A Python agent needs a container.

### Do I need a framework to build an agent?

No. An agent is a loop: ask the model, run the tools it names, add the results, and ask again. The example does this in about 40 lines. A framework helps when you need memory, many tools, or several agents that work together.

### What does running an agent on Ploy cost?

Pro is $10 per month for the organization after 7 free days, and it includes workflows, the database, and logs. The AI gateway is part of the Pro plan. A price for model usage is not published yet. If you call a model provider with your own key instead, that provider bills you.
