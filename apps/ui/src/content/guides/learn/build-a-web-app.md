---
section: "learn"
slug: "build-a-web-app"
order: 1
title: "How to build a web app, from an empty folder to a public address"
label: "How to build a web app"
metaTitle: "How to build a web app: step by step, with code"
description: "Build a web app in six short steps: page, server code, database, and hosting. A complete Next.js example with every file, and what to add for real users."
answer: "To build a web app, you need a page that people use, server code that checks and saves their input, and a database that keeps it. This guide builds all three as a small notes app with Next.js and SQL, runs it on your machine, and puts it online. You need Node.js and a terminal."
updated: "2026-12-25"
project: "notes"
docs:
  - label: "Next.js on Ploy"
    href: "https://docs.meetploy.com/nextjs"
  - label: "Databases in Next.js"
    href: "https://docs.meetploy.com/nextjs/database"
  - label: "Sign-in in Next.js"
    href: "https://docs.meetploy.com/auth/nextjs"
related:
  - label: "Website with a database, without a framework"
    href: "/use-cases/website-with-database"
  - label: "Let a coding agent build it"
    href: "/use-cases/coding-agents"
  - label: "Next.js hosting"
    href: "/deploy/nextjs"
  - label: "Pricing"
    href: "/pricing"
---

## 1. Decide what the first version does

Write one sentence: who does what with it? "I write a note and find it again later" is enough for a first version. Leave out accounts, settings, and payments until the one thing works.

Then list what has to be remembered. Here it is a list of notes, and each note has a text. That list is your database.

## 2. Create the project

```bash
npx @meetploy/cli init notes -t nextjs
cd notes
npm install
npm install @meetploy/nextjs
```

This creates a small Next.js app. Next.js is a framework in which the page and the server code live in one project. If you prefer plain HTML without a framework, build the [guestbook](/use-cases/website-with-database) instead.

## 3. Add a database

Tell the app that it has one. Replace `ploy.yaml`:

```yaml
kind: nextjs
db:
  DB: notes
```

Describe the table in `migrations/001_create_notes.sql`:

```sql
CREATE TABLE notes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	text TEXT NOT NULL
);
```

This file is called a migration. It runs once on your machine and once online, so both databases have the same tables.

Replace `next.config.mjs`. The middle part starts the database on your machine:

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

Then create the types, so that your editor knows the database:

```bash
npx ploy types
```

## 4. Write the page

Replace `app/page.tsx`. The page reads the notes on the server, so the browser gets finished HTML:

```tsx
import { getPloyContext } from "@meetploy/nextjs";

export const dynamic = "force-dynamic";

export default async function Page() {
  const { env } = getPloyContext();
  const { results } = await env.DB.prepare(
    "SELECT id, text FROM notes ORDER BY id DESC LIMIT 100",
  ).all<{ id: number; text: string }>();

  return (
    <main>
      <h1>Notes</h1>
      <form action="/notes" method="post">
        <input name="text" aria-label="Note" maxLength={500} required />
        <button>Add</button>
      </form>
      <ul>
        {results.map((note) => (
          <li key={note.id}>{note.text}</li>
        ))}
      </ul>
    </main>
  );
}
```

## 5. Save the input

The form sends its text to `/notes`. This route checks the text, stores it, and sends the browser back to the page. Create `app/notes/route.ts`:

```ts
import { getPloyContext } from "@meetploy/nextjs";

export async function POST(request: Request) {
  const form = await request.formData();
  const text = String(form.get("text") ?? "").trim();
  if (!text || text.length > 500) {
    return new Response("Write 1 to 500 characters", { status: 400 });
  }

  const { env } = getPloyContext();
  await env.DB.prepare("INSERT INTO notes (text) VALUES (?)").bind(text).run();
  return new Response(null, { status: 303, headers: { Location: "/" } });
}
```

The browser checks the length as well, but only the check on the server counts, because anyone can send a request without your form.

Start the app:

```bash
npm run dev
```

Open `http://localhost:3000`, add a note, and reload the page. The note is still there.

<!-- deploy -->

## What to add before other people use it

| Next step                   | Why                                                                                     | How                                                                                                   |
| --------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Sign-in                     | At the moment everyone sees and adds the same notes                                     | [Sign-in for Next.js](https://docs.meetploy.com/auth/nextjs), then store the user's id with each note |
| Your own domain             | People remember it                                                                      | Add it to the project in the dashboard. Needs the Pro plan                                            |
| Slow work in the background | Nobody waits for an email to be sent                                                    | [Queue and cron](/use-cases/nextjs-background-jobs)                                                   |
| Error alerts                | You hear of problems before your users tell you. In beta and off until you turn them on | [Error alerts](/features/error-alerts)                                                                |

## Ploy or another host?

The app above uses SQLite and the settings of Ploy, so it runs on Ploy as it is. The page and the form would work on any host for Next.js, and there you would connect a separate database. [Next.js hosting](/deploy/nextjs) compares the prices and says when Vercel, Railway, or Render is the better choice.

## FAQ

### How long does it take to build a web app?

A first version with one page and one table takes an afternoon, and with a coding agent often less. Most of the time goes into what comes later: accounts, unusual input, design, and support.

### What is the difference between a website and a web app?

A website mostly shows content. A web app lets people do something and remembers it, so it needs server code and a database.

### Which programming language should I use?

TypeScript is a good first choice, because the same language works in the browser and on the server. Python, PHP, and Ruby are good choices too, but they need another host, because Ploy runs only TypeScript and JavaScript.
