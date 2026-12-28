---
section: "deploy"
slug: "nextjs"
order: 1
title: "Next.js hosting with a database, queues, and cron"
label: "Next.js hosting"
metaTitle: "Next.js hosting with a database, queues, and cron"
description: "Host a Next.js app and its database, background jobs, and schedules in one place. Copy the ploy.yaml, see what is not supported, and compare prices."
answer: 'To host a Next.js app on Ploy, add a ploy.yaml with kind: nextjs, set output: "standalone" in the Next.js config, and push. The same file declares a SQL database, queues, and cron jobs, so they need no second provider. The Pro plan is $10 per month for the whole organization, after 7 free days.'
updated: "2026-12-25"
project: "my-app"
docs:
  - label: "Next.js on Ploy"
    href: "https://docs.meetploy.com/nextjs"
  - label: "Databases in Next.js"
    href: "https://docs.meetploy.com/nextjs/database"
  - label: "ploy.yaml reference"
    href: "https://docs.meetploy.com/platform/configuration"
related:
  - label: "Tutorial: deploy Next.js step by step"
    href: "/blog/deploy-nextjs-on-ploy"
  - label: "Next.js background jobs"
    href: "/use-cases/nextjs-background-jobs"
  - label: "Ploy vs Vercel"
    href: "/compare/vercel"
  - label: "Pricing"
    href: "/pricing"
---

## Start a new app

```bash
npx @meetploy/cli init my-app -t nextjs
cd my-app
npm install
npm run dev
```

The app runs on `http://localhost:3000`. No account is needed until you deploy.

## Prepare an existing app

Two files are enough. `ploy.yaml` in the project folder:

```yaml
kind: nextjs
```

And the standalone output in `next.config.mjs`:

```js
/** @type {import("next").NextConfig} */
const nextConfig = {
  output: "standalone",
};

export default nextConfig;
```

Commit the lockfile. The build uses it to pick npm, pnpm, or Yarn.

<!-- deploy -->

## Add a database, a queue, or a schedule

Install the helper package:

```bash
npm install @meetploy/nextjs
```

Then each resource is a line in `ploy.yaml`, and Ploy creates it on the next deploy:

```yaml
kind: nextjs
db:
  DB: my_app
queue:
  EMAILS: my_app_emails
cron:
  CLEANUP: "0 3 * * *"
```

To use them on your machine as well, load them in `next.config.mjs`:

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

- The [database](/learn/build-a-web-app) is SQLite. Server Components and route handlers query it with `getPloyContext().env.DB`.
- [Queue messages and schedules](/use-cases/nextjs-background-jobs) are handled in one file, `app/ploy.ts`.
- Sign-in, file storage, durable workflows, and an AI gateway work the same way. The AI gateway is part of the Pro plan. A price for model usage is not published yet.

## What does not work

Check these before you move an app:

| Feature                                                            | On Ploy                                                                                                            |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Next.js version                                                    | 16 and later. Version 15 builds with a warning, older versions fail                                                |
| Incremental static regeneration, `revalidatePath`, `revalidateTag` | Not supported by default. Pages render on request, or are cached until the next deploy with `nextjs.cache: static` |
| `next/image`                                                       | Images are served as they are, without resizing or format conversion                                               |
| Postgres or MySQL                                                  | Not included. The built-in database is SQLite. An external database works if it can be reached over HTTP           |
| Regions                                                            | One region, in the central United States. Visitors far away wait longer                                            |
| Docker images, custom servers                                      | Not supported                                                                                                      |

## What Next.js hosting costs

These are the published prices for the smallest paid plan that allows a commercial site:

| Host                                                 | Price per month                                     | Database                                     | Runs best                                     |
| ---------------------------------------------------- | --------------------------------------------------- | -------------------------------------------- | --------------------------------------------- |
| [Ploy Pro](/pricing)                                 | $10 per organization                                | SQLite included                              | Full-stack apps with jobs and schedules       |
| [Vercel Pro](https://vercel.com/pricing)             | $20 with $20 of usage credit and one developer seat | From marketplace partners                    | Every Next.js feature, on a global network    |
| [Netlify Personal](https://www.netlify.com/pricing/) | $9 with 1,000 credits                               | Included, billed by credits                  | Sites with a global network and team previews |
| [Railway Hobby](https://railway.com/pricing)         | $5 minimum, then by usage                           | Postgres as another service, billed by usage | Next.js as a long-running Node.js server      |
| [Render](https://render.com/pricing)                 | $7 for 512 MB of memory                             | Postgres from $6                             | Next.js as a long-running Node.js server      |

Read from each provider's pricing page on December 25, 2026. Vercel's free Hobby plan is for personal, non-commercial use.

**Choose Vercel** if you rely on incremental static regeneration, image optimization, or fast responses on every continent. Vercel makes Next.js, and its support for it is the most complete. **Choose Railway or Render** if you need Postgres next to the app or a server that keeps running. **Choose Ploy** if the app needs a database, jobs, and schedules, and one flat price for them matters more than a global network.

## FAQ

### Can I host a Next.js app without Vercel?

Yes. Next.js runs on any host that supports its Node.js server or has an adapter for it, including Ploy, Netlify, Railway, Render, and your own server. Check the features your app uses first, because image optimization and incremental static regeneration differ between hosts.

### Which database works with Next.js on Ploy?

SQLite is built in: add a db entry to ploy.yaml and query it from server code. Hosted databases with an HTTP API also work, with their address and key stored as environment variables.

### Is there a free plan for Next.js hosting on Ploy?

Every new account gets 7 days of the Pro plan free and adds a card at sign-up. After that Pro is $10 per month. An organization that cancels moves to a Free plan with lower limits and without custom domains.
