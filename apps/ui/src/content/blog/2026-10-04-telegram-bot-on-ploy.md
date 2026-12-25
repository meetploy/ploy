---
id: "10"
slug: "telegram-bot-on-ploy"
date: "2026-10-04"
updated: "2026-12-25"
title: "How to make a Telegram bot with a webhook and memory"
summary: "How to make a Telegram bot from scratch: create it with BotFather, receive messages on a webhook, reply through the Bot API, remember each chat, and send scheduled messages, all in one serverless worker that costs nothing while idle."
categories: ["Guides"]
image:
  src: "/blog/telegram-bot-on-ploy.png"
  alt: "Abstract indigo glow on a dark background representing a serverless Telegram bot on Ploy"
  width: 1536
  height: 1024
---

To make a Telegram bot you need three things: a bot token from BotFather, a public HTTPS URL that Telegram can call when someone sends a message (a webhook), and a few lines of code that answer each update through the Bot API. This guide walks through all three and ends with a bot that is live.

A Telegram bot is a small HTTP server that Telegram calls whenever someone sends a message. That makes it a perfect serverless workload, except that a useful bot also needs memory, something to do on a schedule, and somewhere to run that does not cost money while nobody is chatting.

**Ploy** covers all of that in one worker. In this guide you build a serverless Telegram bot on Ploy with `@meetploy/start`: a validated webhook route, replies through the Telegram Bot API with plain `fetch`, per-chat memory in a state binding, answers from the built-in AI gateway, and a cron trigger that sends a daily message. No framework beyond `@meetploy/start`, and nothing runs when the bot is idle.

## Step 1: Create the bot with BotFather

Every Telegram bot starts in a chat with [@BotFather](https://t.me/BotFather), Telegram's own bot for managing bots:

1. Open a chat with **@BotFather** and send `/newbot`.
2. Choose a display name, then a username. The username must end in `bot`, for example `acme_helper_bot`.
3. BotFather replies with an **HTTP API token**. Treat it like a password: anyone who has it controls the bot.
4. Optionally send `/setdescription` and `/setcommands` to set the text and the command menu users see.

Keep the token; it becomes the `TELEGRAM_BOT_TOKEN` environment variable below.

## Step 2: Set up the project

```bash
pnpm add @meetploy/start @meetploy/types
pnpm add -D @meetploy/cli typescript
```

```yaml
kind: worker
build: pnpm build
out: dist
state:
  STATE: default
ai: true
cron:
  MORNING_DIGEST: "0 9 * * *"
```

- `state` is a durable key-value store; the bot keeps each chat's recent messages there.
- `ai: true` gives the worker `env.AI.run()` for replies.
- `cron` fires the `scheduled` handler at 09:00 every day.

Add two environment variables in the Ploy project settings (and in a local `.env`): `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET`, the latter any random string. They are available as `env.vars.TELEGRAM_BOT_TOKEN` and `env.vars.TELEGRAM_WEBHOOK_SECRET` with nothing to declare. Run `pnpm ploy types` so `PloyEnv` knows about `STATE`, `AI`, and `vars`.

## Step 3: Send messages through the Telegram Bot API

The Bot API is plain HTTPS, so a worker needs only `fetch`:

```typescript
export async function sendMessage(
  token: string,
  chatId: number,
  text: string,
): Promise<void> {
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
}
```

## Step 4: Receive messages on a webhook

Telegram POSTs an `Update` object to your webhook. The route validates the parts it uses, checks the secret header Telegram sends with every call, appends the message to the chat's memory, asks the AI gateway for a reply, and sends it back:

```typescript
import { ploy, z } from "@meetploy/start";

import { sendMessage } from "./telegram.js";

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

interface ChatCompletion {
  choices: { message: { content: string } }[];
}

const update = z.object({
  message: z
    .object({
      chat: z.object({ id: z.number() }),
      text: z.string().optional(),
    })
    .optional(),
});

const worker = ploy<PloyEnv>()
  .post(
    "/telegram/webhook",
    { body: update, response: z.object({ ok: z.boolean() }) },
    async (ctx) => {
      const secret = ctx.request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (secret !== ctx.env.vars.TELEGRAM_WEBHOOK_SECRET) {
        return ctx.json({ ok: false }, 401);
      }

      const message = ctx.body.message;
      if (!message?.text) {
        return { ok: true };
      }

      const key = `chat:${message.chat.id}`;
      const history =
        (await ctx.env.STATE.get<ChatMessage[]>(key, "json")) ?? [];
      history.push({ role: "user", content: message.text });

      const completion = await ctx.env.AI.run<ChatCompletion>("auto", {
        messages: [
          {
            role: "system",
            content: "You are a concise assistant inside a Telegram chat.",
          },
          ...history.slice(-20),
        ],
      });
      const reply = completion.choices[0].message.content;

      history.push({ role: "assistant", content: reply });
      await ctx.env.STATE.put(key, JSON.stringify(history.slice(-20)), {
        expirationTtl: 60 * 60 * 24 * 7,
      });

      await sendMessage(
        ctx.env.vars.TELEGRAM_BOT_TOKEN,
        message.chat.id,
        reply,
      );
      return { ok: true };
    },
  )
  .scheduled(async (event, env) => {
    const subscribers = await env.STATE.list({ prefix: "subscriber:" });
    for (const { name } of subscribers.keys) {
      const chatId = Number(name.slice("subscriber:".length));
      await sendMessage(
        env.vars.TELEGRAM_BOT_TOKEN,
        chatId,
        "Good morning. Here is your daily digest.",
      );
    }
  })
  .build();

export default worker;
```

A few details that matter:

- **Return 200 quickly.** Telegram retries updates that do not get a 2xx, so the route answers `{ ok: true }` even for messages it ignores.
- **Memory is a list per chat** under `chat:<id>`, trimmed to the last 20 turns and expired after a week with `expirationTtl`. For larger histories, swap `state` for a `db` binding and a `messages` table.
- **The daily digest** iterates `subscriber:<chatId>` keys. Add a `/subscribe` command that does `env.STATE.put(\`subscriber:${chatId}\`, "1")` and you have opt-in scheduled messages.

## Step 5: Deploy and register the webhook

Deploy first so you have a URL, then tell Telegram where to send updates, including the secret it should echo in the header:

```bash
curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
  -d "url=https://your-bot.ploy.app/telegram/webhook" \
  -d "secret_token=$TELEGRAM_WEBHOOK_SECRET"
```

Push to GitHub, connect the repository in the Ploy dashboard, and every later push redeploys the bot. Preview branches get their own URL, so you can point a second test bot at a feature branch.

## Local development

`pnpm ploy dev` runs the worker with a local state store, a cron scheduler that fires `MORNING_DIGEST` on time, and a dashboard at `http://localhost:4000` where you can inspect state keys and trigger the cron by hand. To receive real Telegram updates locally, expose the dev port with any tunnel and register that URL as the webhook; switch it back to the production URL afterwards.

## Frequently Asked Questions

### Why a webhook instead of long polling?

Long polling needs a process that is always running. A webhook is one HTTP request per message, which is exactly what a serverless worker is built for, and it costs nothing while the bot is idle.

### Can the bot run without the AI gateway?

Yes. Drop `ai: true` and replace the `env.AI.run()` call with your own logic; the webhook, memory, and cron parts are independent.

### Where should long conversations go?

Use a `db` binding and a `messages` table with `chat_id`, `role`, `content`, and `created_at` columns. The state store is for small, hot values; SQLite is for history you want to query.

### Does the cron run on the Free plan?

Cron and state do; each cron run has a CPU-time budget that depends on the plan (10 s on Free). The AI gateway this bot uses for its replies needs a paid plan or the 7-day Pro trial every new account starts with. A price for model usage is not published yet. Self-hosting removes the plan limits.

## Get started

- **[Deploy a Telegram bot on Ploy free](https://meetploy.com/signup)**
- See how [cron and timers](/features/cron), [state](/features/storage), and the [AI gateway](/features/ai) work on Ploy
- Read the docs for [state](https://docs.meetploy.com/features/state), [cron](https://docs.meetploy.com/features/cron), and [AI](https://docs.meetploy.com/features/ai)
- Next: [Build an AI app with the Ploy AI gateway](/blog/build-ai-app-with-ploy-ai-gateway)
