---
section: "learn"
slug: "serverless-database"
order: 2
title: "What is a serverless database?"
label: "What is a serverless database?"
metaTitle: "What is a serverless database? With examples"
description: "A serverless database runs without a server that you size or restart. How it works, when it saves money, its drawbacks, and how the main ones differ."
answer: "A serverless database is a database that you use without choosing, paying for, or restarting a server. The provider starts computing power when a query arrives and stops it when nobody asks. You pay for use or a flat price, not for a machine that is mostly idle. Neon, Turso, Cloudflare D1, and Ploy's built-in SQLite are examples."
updated: "2026-12-25"
docs:
  - label: "Databases on Ploy"
    href: "https://docs.meetploy.com/databases"
  - label: "Databases in Next.js"
    href: "https://docs.meetploy.com/nextjs/database"
  - label: "Drizzle ORM with Ploy Start"
    href: "https://docs.meetploy.com/start/database"
related:
  - label: "Cheap database hosting compared"
    href: "/learn/cheap-database-hosting"
  - label: "Website with a database"
    href: "/use-cases/website-with-database"
  - label: "Databases on Ploy"
    href: "/features/database"
  - label: "Serverless hosting explained"
    href: "/learn/serverless-hosting"
---

## Serverless or a normal managed database?

|                           | Managed database                      | Serverless database                                      |
| ------------------------- | ------------------------------------- | -------------------------------------------------------- |
| You choose                | A machine with memory and CPU         | Nothing, or an upper limit                               |
| When nobody uses it       | You pay for the machine               | You pay for storage only, or a flat price                |
| When many people use it   | You move to a bigger machine          | It grows by itself, within the plan                      |
| Connections               | A limited number, often with a pooler | HTTP or a binding, without a fixed number of connections |
| First query after a pause | Fast                                  | Can be slower, if the provider had stopped it            |

The word says nothing about the kind of database. Some speak Postgres, some MySQL, some SQLite, and some are document stores.

## What does it look like in code?

With most providers you store a connection string as a secret and open a connection. On Ploy the database is part of the app, so there is no connection string. You declare it in `ploy.yaml`:

```yaml
kind: dynamic
build: npm run build
out: dist
db:
  DB: my_app
```

And query it from the code:

```ts
const user = await env.DB.prepare("SELECT id, name FROM users WHERE email = ?")
  .bind(email)
  .first();
```

[Website with a database](/use-cases/website-with-database) has the complete project to copy.

## How the main serverless databases differ

| Database                                                                | Kind                              | What happens when it is idle                                                  | Good for                                                       |
| ----------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------- |
| [Neon](https://neon.com/pricing)                                        | Postgres                          | Compute stops after 5 minutes. On the paid plans you can switch that off      | Apps that need Postgres and a copy of the data for each branch |
| [Turso](https://turso.tech/pricing)                                     | SQLite                            | Billed by rows, not by time                                                   | Many small databases, for example one per customer             |
| [Cloudflare D1](https://developers.cloudflare.com/d1/platform/pricing/) | SQLite                            | Billed by rows, not by time                                                   | Apps on Cloudflare Workers                                     |
| [Supabase](https://supabase.com/pricing)                                | Postgres, on a machine of its own | Free projects are paused after a week without use. Paid projects keep running | Postgres with sign-in, storage, and an API around it           |
| [Ploy](/features/database)                                              | SQLite                            | Nothing to pay per query or per hour                                          | Apps that run on Ploy and want the database included           |

Read from each provider's website on December 25, 2026. Supabase is often named in this list, but its paid databases run all the time, so it is closer to a managed database.

## When a serverless database is the wrong choice

- **Constant heavy load.** A machine that is busy all day is often cheaper at a fixed price than per query.
- **Every query must be fast, always.** Choose a database that never stops, or a provider that lets you switch the pause off.
- **Many programs write at the same time.** SQLite lets one writer in at a time. That is fine for most web apps and wrong for a busy ledger. Use Postgres there.
- **Special extensions.** PostGIS and similar tools exist only for Postgres.

Ploy's database has two more limits: it can be used only from apps on Ploy and its command line, and there are no automatic backups yet.

## FAQ

### Is a serverless database really without a server?

No. Servers exist, but the provider runs them, and you never see or size them.

### Is a serverless database cheaper?

For small apps and uneven traffic, yes, because you do not pay for idle time. For constant heavy traffic, a fixed machine is often cheaper.

### Is SQLite a serverless database?

SQLite itself is a library that reads and writes a file, so it needs no server at all. Turso, Cloudflare D1, and Ploy run it for you and make it available to web apps.
