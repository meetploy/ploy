---
section: "use-cases"
slug: "nextjs-background-jobs"
order: 2
title: "Next.js background jobs with a queue and a cron schedule"
label: "Next.js background jobs"
metaTitle: "Next.js background jobs: queue and cron example"
description: "Run work after the response and on a schedule in a Next.js app: a queue with retries, a nightly cron job, and the complete code to copy and run locally."
answer: "To run background jobs in Next.js, put the slow work into a queue and return the response at once. A separate handler takes each message, and a message that fails is tried again. On Ploy, the queue and the cron schedule are two entries in ploy.yaml, and both handlers live in app/ploy.ts in the same app."
updated: "2026-12-25"
project: "jobs"
docs:
  - label: "Queues in Next.js"
    href: "https://docs.meetploy.com/nextjs/queues"
  - label: "Cron in Next.js"
    href: "https://docs.meetploy.com/nextjs/cron"
  - label: "Workflows in Next.js"
    href: "https://docs.meetploy.com/nextjs/workflows"
related:
  - label: "Next.js hosting"
    href: "/deploy/nextjs"
  - label: "Queues, workflows, or cron: which one?"
    href: "/blog/background-jobs-queues-workflows"
  - label: "Queues on Ploy"
    href: "/features/queues"
  - label: "Cron on Ploy"
    href: "/features/cron"
---

## Create the app

```bash
npx @meetploy/cli init jobs -t nextjs
cd jobs
npm install
npm install @meetploy/nextjs
```

The example answers a sign-up at once, sends the welcome email in the background, and deletes old records every night.

## Add the queue and the schedule

Replace `ploy.yaml`:

```yaml
kind: nextjs
db:
  DB: jobs
queue:
  EMAILS: jobs_emails
cron:
  CLEANUP: "0 3 * * *"
```

`CLEANUP` runs every day at 3:00 UTC. The table for finished emails goes into `migrations/001_create_sent_emails.sql`:

```sql
CREATE TABLE sent_emails (
	id TEXT PRIMARY KEY,
	recipient TEXT NOT NULL,
	sent_at INTEGER NOT NULL
);
```

Replace `next.config.mjs`, so that the queue and the database also exist on your machine:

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

Generate the types for these names:

```bash
npx ploy types
```

## Send a message from a route

`app/api/signup/route.ts`:

```ts
import { getPloyContext } from "@meetploy/nextjs";

export async function POST(request: Request) {
  const { email } = (await request.json()) as { email?: string };
  if (!email) {
    return Response.json({ error: "email is required" }, { status: 400 });
  }

  const { env } = getPloyContext();
  const { messageId } = await env.EMAILS.send({ to: email });

  return Response.json({ messageId }, { status: 202 });
}
```

The response goes out as soon as the message is stored. The visitor never waits for the email.

## Handle the message and the schedule

Both handlers are in `app/ploy.ts`:

```ts
export default {
  async message(event, env) {
    const { to } = event.payload as { to: string };

    // Delivery is at least once, so check whether this message is already done.
    const done = await env.DB.prepare("SELECT 1 FROM sent_emails WHERE id = ?")
      .bind(event.id)
      .first();
    if (done) {
      return;
    }

    console.log(`Sending the welcome email to ${to}`);

    await env.DB.prepare(
      "INSERT INTO sent_emails (id, recipient, sent_at) VALUES (?, ?, ?)",
    )
      .bind(event.id, to, Date.now())
      .run();
  },

  async scheduled(event, env) {
    const monthAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    await env.DB.prepare("DELETE FROM sent_emails WHERE sent_at < ?")
      .bind(monthAgo)
      .run();
    console.log(`Cleanup ran for ${event.cron}`);
  },
} satisfies Ploy;
```

Replace the `console.log` with the call to your email provider. If the handler throws, the message comes back. If it throws after the email was sent but before the row was written, the email can go out twice, so pass `event.id` as the idempotency key if your provider supports one.

## Try it

Start the app with `npm run dev`, then in a second terminal:

```bash
curl -X POST http://localhost:3000/api/signup -H "Content-Type: application/json" -d '{"email":"ada@example.com"}'
```

You get a `202` with a message id, and the first terminal prints the line from the handler.

<!-- deploy -->

## How reliable is it?

| Question                            | Answer                                                                                                                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| What happens when a handler throws? | The message is tried again after 1 and then 2 seconds, 3 attempts in total                                                                     |
| And after the last attempt?         | It moves to a dead letter list, which the dashboard shows                                                                                      |
| How often can cron run?             | Several times a minute, with a 6-field expression such as `*/10 * * * * *`                                                                     |
| How much CPU time does a job get?   | Per message 5 seconds on Free and 30 on Pro, per cron run 10 seconds on Free and 5 minutes on Pro. Waiting for a network answer does not count |
| Can a message wait?                 | Yes, send it with `delaySeconds`                                                                                                               |

For a job with several steps, such as charge, then ship, then email, use a [workflow](/features/workflows). It remembers which steps are done, so a retry does not start again from the first one.

## When another tool fits better

- **Your app stays on another host.** Services such as Inngest, Trigger.dev, and QStash call an app wherever it runs. Ploy's queue works only for apps on Ploy.
- **A job runs for hours or needs FFmpeg, Python, or a browser.** You need a server or container for it.
- **You only need one daily job** and are already on Vercel. Its built-in cron jobs do that.

## FAQ

### Can Next.js run background jobs without a queue?

Next.js can run code after the response with the after function, but the work is lost if it fails or the process stops. A queue stores the message first and tries again, so use one for anything that must happen.

### Is a cron job in Next.js the same as a queue?

No. A cron job starts at a time, and a queue starts when something happens. They work well together: a nightly cron job can put one message per customer into a queue.

### Do I need Redis for background jobs?

Not on Ploy. The queue is part of the platform and is declared in ploy.yaml. Libraries such as BullMQ need Redis and a worker process that is always running.
