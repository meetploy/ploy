---
section: "learn"
slug: "cheap-database-hosting"
order: 3
title: "Cheap database hosting: what a small database costs in 2026"
label: "Cheap database hosting"
metaTitle: "Cheap database hosting compared: prices for 2026"
description: "What does a small SQL database cost per month? Eight providers compared at the same size, with free plans, what pauses, and who should pick which one."
answer: "The cheapest hosting for a small SQL database is a free plan: Neon, Turso, Supabase, and Cloudflare D1 all have one. Paid plans for a small one start at about $3 to $6 per month. If you also pay for hosting the app, compare the total, because the database is often the smaller part of the bill."
updated: "2026-12-25"
docs:
  - label: "Databases on Ploy"
    href: "https://docs.meetploy.com/databases"
  - label: "Sign-up and free trial"
    href: "https://docs.meetploy.com/sign-up"
related:
  - label: "What is a serverless database?"
    href: "/learn/serverless-database"
  - label: "Website with a database"
    href: "/use-cases/website-with-database"
  - label: "Supabase alternatives"
    href: "/alternatives/supabase"
  - label: "Ploy pricing"
    href: "/pricing"
---

## Free plans

| Provider                                                                | Kind     | Free every month                                     | What to know                                                                  |
| ----------------------------------------------------------------------- | -------- | ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| [Neon](https://neon.com/pricing)                                        | Postgres | 1 GB per project, 100 compute-unit hours per project | No card. Stops after 5 minutes without use and starts again on the next query |
| [Turso](https://turso.tech/pricing)                                     | SQLite   | 5 GB, 100 databases, 500 million rows read           | No card                                                                       |
| [Supabase](https://supabase.com/pricing)                                | Postgres | 500 MB per project, 2 active projects                | Paused after a week without use. No automatic backups                         |
| [Cloudflare D1](https://developers.cloudflare.com/d1/platform/pricing/) | SQLite   | 5 GB, 5 million rows read per day                    | Made for apps on Cloudflare Workers                                           |
| [Render](https://render.com/pricing)                                    | Postgres | 256 MB of memory                                     | Meant for trying it out, with limits                                          |

A free plan is the right start for a hobby project. Before you store something important, look up what happens when you reach the limit, and whether there are backups.

## Paid plans for a small database

The example is a database with 1 GB of data for a small app with little traffic:

| Provider                                                                | Kind     | Price per month               | How it is calculated                                                                                                                            |
| ----------------------------------------------------------------------- | -------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [Neon Launch](https://neon.com/pricing)                                 | Postgres | about $3 to $20               | $0.35 for 1 GB, plus $0.106 per compute hour. A quarter unit that is awake for 100 hours costs $2.65. If it is awake all month, it costs $19.35 |
| [PlanetScale](https://planetscale.com/pricing)                          | Postgres | from $5                       | Single node, for development and little traffic                                                                                                 |
| [Cloudflare D1](https://developers.cloudflare.com/d1/platform/pricing/) | SQLite   | $5                            | Workers Paid plan, which also hosts the app. 5 GB included                                                                                      |
| [Railway](https://railway.com/pricing)                                  | Postgres | from $5                       | Minimum of the Hobby plan, then by memory and CPU used                                                                                          |
| [Turso Developer](https://turso.tech/pricing)                           | SQLite   | $5.99, or $4.99 billed yearly | 9 GB and 2.5 billion rows read included                                                                                                         |
| [Render](https://render.com/pricing)                                    | Postgres | $6.30                         | $6 for 256 MB of memory, plus $0.30 per GB of storage                                                                                           |
| [Ploy Pro](/pricing)                                                    | SQLite   | $10                           | Includes hosting for the app, queues, and cron. Only for apps on Ploy                                                                           |
| [Supabase Pro](https://supabase.com/pricing)                            | Postgres | $25                           | Sign-in, storage, an API, and daily backups included                                                                                            |

All prices were read from the providers' pages on December 25, 2026, in US dollars and without tax. PlanetScale's MySQL plans start at $39.

## The price with the app

A database alone is of little use. This is the total for a small app that is always available, on the smallest paid plans:

| Setup                            | App | Database | Total per month |
| -------------------------------- | --- | -------- | --------------- |
| Cloudflare Workers with D1       | $5  | included | $5              |
| Ploy Pro                         | $10 | included | $10             |
| Render web service with Postgres | $7  | $6.30    | $13.30          |
| Vercel Pro with Neon Launch      | $20 | from $3  | from $23        |

These plans are not equal. Render gives you a server that keeps running and Postgres. Vercel has a global network. Cloudflare has a global network too, and bills by use above the included amounts. Ploy has one region and SQLite, and adds queues, workflows, and sign-in to the flat price.

## Which one should I choose?

- **A hobby project that must cost nothing:** Neon for Postgres, Turso for SQLite.
- **You want the lowest paid price for app and database together:** Cloudflare Workers with D1.
- **You need Postgres and backups for a business:** Neon, Supabase, or Render.
- **You want app, database, and background jobs at one flat price:** Ploy. Check first whether SQLite and one region are enough, and keep in mind that automatic backups do not exist yet.
- **You know how to run a server:** a virtual server for a few dollars runs any database. Updates, backups, and security are then your job.

## FAQ

### What is the cheapest way to host a database?

A free plan, as long as your data fits. Neon, Turso, Supabase, and Cloudflare D1 offer one without an end date. Paid plans for a small database start at about $3 to $6 per month.

### Can I host a database for free forever?

The free plans of Neon, Turso, and Cloudflare have no end date. Providers do change them, so keep a copy of your data.

### Is SQLite good enough, or do I need Postgres?

SQLite is enough for most apps with one codebase and normal traffic. Choose Postgres if several programs write at the same time, if you need its extensions, or if you want to move between many providers.
