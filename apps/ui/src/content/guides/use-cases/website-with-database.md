---
section: "use-cases"
slug: "website-with-database"
order: 1
title: "How to create a website with a database"
label: "Website with a database"
metaTitle: "Create a website with a database: code and hosting"
description: "Build a small website that stores data in SQL: five short files, one command to run it, and one to put it online. Hosting and database are one project."
answer: "To create a website with a database you need three things: a page with a form, server code that saves the form, and a database that keeps it. On Ploy they are one small project. Copy the five files below, run npm run dev, and you have a guestbook that stores its entries in SQL."
updated: "2026-12-25"
project: "guestbook"
docs:
  - label: "Databases"
    href: "https://docs.meetploy.com/databases"
  - label: "Workers"
    href: "https://docs.meetploy.com/workers"
  - label: "Sign-in for your users"
    href: "https://docs.meetploy.com/auth"
related:
  - label: "How to build a web app"
    href: "/learn/build-a-web-app"
  - label: "Cheap database hosting compared"
    href: "/learn/cheap-database-hosting"
  - label: "Databases on Ploy"
    href: "/features/database"
  - label: "Pricing"
    href: "/pricing"
---

## Write the files

Make a folder named `guestbook` and create these files in it. You need Node.js on your machine and nothing else.

`package.json`:

```json
{
  "name": "guestbook",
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

`ploy.yaml` tells Ploy how to build the site and that it needs a database:

```yaml
kind: dynamic
build: npm run build
out: dist
db:
  DB: guestbook
```

The table, in `migrations/001_create_entries.sql`:

```sql
CREATE TABLE entries (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	message TEXT NOT NULL,
	created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

The website itself, in `src/index.ts`:

```ts
import type { Database } from "@meetploy/types";

interface Env {
  DB: Database;
}

interface Entry {
  name: string;
  message: string;
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export default {
  async fetch(request: Request, env: Env) {
    if (request.method === "POST") {
      const form = await request.formData();
      const name = String(form.get("name") ?? "").trim();
      const message = String(form.get("message") ?? "").trim();
      if (!name || !message) {
        return new Response("Name and message are required", { status: 400 });
      }
      await env.DB.prepare("INSERT INTO entries (name, message) VALUES (?, ?)")
        .bind(name.slice(0, 80), message.slice(0, 500))
        .run();
      return new Response(null, { status: 303, headers: { Location: "/" } });
    }

    const { results } = await env.DB.prepare(
      "SELECT name, message FROM entries ORDER BY id DESC LIMIT 50",
    ).all<Entry>();

    const items = results
      .map(
        (entry) =>
          `<li><b>${escapeHtml(entry.name)}</b>: ${escapeHtml(entry.message)}</li>`,
      )
      .join("");

    return new Response(
      `<!doctype html>
<html lang="en">
<title>Guestbook</title>
<h1>Guestbook</h1>
<form method="post">
	<input name="name" placeholder="Name" required>
	<input name="message" placeholder="Message" required>
	<button>Sign</button>
</form>
<ul>${items}</ul>
</html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  },
};
```

## Run it on your machine

```bash
printf 'node_modules\ndist\n.ploy\n.env\n' > .gitignore
npm install
npm run dev
```

Open `http://localhost:8787` and sign the guestbook. The entry is still there after a restart: `ploy dev` keeps a local copy of the database in the `.ploy` folder. It also prints the address of a dashboard where you can look into the tables.

<!-- deploy -->

## How the pieces work together

1. The browser sends the form as a `POST` request.
2. `fetch` in `src/index.ts` receives it, checks it, and inserts a row.
3. The visitor is sent back to the page, which reads the last 50 rows and prints them.

Two details keep the site safe. Values go into the SQL statement through `bind`, never by joining strings, so nobody can inject SQL. And everything a visitor typed passes through `escapeHtml` before it is shown, so nobody can inject a script.

To change the table later, add a second file such as `migrations/002_add_email.sql`. Ploy runs new migrations on the next production deploy, before the new version goes live.

## When this is the wrong choice

- **You do not write code** and want to edit pages in a browser. Use WordPress or a website builder.
- **You need MySQL or Postgres**, for example because an existing PHP or Python project uses it. Ploy's database is SQLite, and Ploy runs only TypeScript and JavaScript.
- **You need automatic database backups.** Ploy does not offer them yet. Databases survive every deploy, but a row you delete by mistake is gone.
- **The site is only text and pictures.** Then you need no database at all, and a [static site](/features/static-sites) is simpler.

## FAQ

### Does a website need a database?

Only if it has to remember something between visits: accounts, orders, comments, bookings, or posts that you edit online. A site with fixed text and pictures does not need one.

### Which database should a small website use?

SQLite is enough for most small websites. It is a full SQL database, needs no separate server, and handles far more reads than a small site gets. Choose Postgres when several applications write to the same data or when you need its extensions.

### How much does hosting a website with a database cost?

On Ploy the website and the database are one price: 7 days free with a card, then $10 per month for all projects in the organization. Other hosts often price the two separately. The page on cheap database hosting compares them.
