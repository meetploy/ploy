---
id: "7"
slug: "ploy-vs-netlify"
date: "2026-10-12"
updated: "2026-12-28"
title: "Moving from Netlify to Ploy: a migration guide"
summary: "How to move a static site or app from Netlify to Ploy: what replaces netlify.toml, Netlify Functions, scheduled functions, and forms, what you gain with built-in databases, queues, and cron, and where Netlify is still the better fit."
categories: ["Guides", "Comparisons"]
image:
  src: "/blog/ploy-vs-netlify.png"
  alt: "Abstract indigo glow on a dark background representing a Ploy versus Netlify comparison"
  width: 1536
  height: 1024
---

Netlify made "push to Git, get a URL" normal for static sites, and it still does that well. The gap shows up when a static site becomes an app: you need a database, a job that runs after a form submit, a scheduled task, and user accounts, and each one is a function, an add-on, or a third-party service wired in by hand.

**Ploy** is an open-source serverless cloud that starts from the same push-to-deploy flow and includes those pieces as platform features declared in `ploy.yaml`. It can also be self-hosted, free. This is a comparison of the two for teams deciding where an app, not just a site, should live. We build Ploy, so we have tried to be careful about what we claim for Netlify; check their current docs for specifics.

This guide covers the move itself. For the feature-by-feature table, see the [Ploy vs Netlify comparison](/compare/netlify); for a wider list of options, see [Netlify alternatives](/alternatives/netlify).

## The short version

| Topic               | Ploy                                                     | Netlify                                     |
| ------------------- | -------------------------------------------------------- | ------------------------------------------- |
| Source              | Open source (AGPLv3)                                     | Proprietary                                 |
| Self-hosting        | Yes, free                                                | No                                          |
| Deploy from Git     | GitHub, or Ploy Git with no GitHub account               | GitHub, GitLab, Bitbucket, Azure DevOps     |
| Preview deployments | Every branch                                             | Deploy Previews per pull request and branch |
| Static sites        | `kind: static`                                           | Core product                                |
| Next.js             | `kind: dynamic` with `@meetploy/nextjs`                  | Netlify Next.js runtime                     |
| Serverless compute  | Workers with `fetch`, queue, cron, and workflow handlers | Netlify Functions and Edge Functions        |
| Database            | SQLite, migrations applied on deploy, included           | Netlify DB and third-party integrations     |
| Queues              | Included                                                 | Background Functions (async, no queue API)  |
| Cron                | Included, 5- or 6-field expressions                      | Scheduled Functions                         |
| Durable workflows   | Included, step retries and resume                        | Not a platform feature                      |
| Authentication      | Included (`auth:` in `ploy.yaml`)                        | Via integrations                            |
| AI gateway          | Part of Pro, OpenAI-compatible                           | Not a platform feature                      |
| Entry price         | 7 days free, then Pro $10/month; self-host free          | Free tier; paid plans per member            |

## Where Ploy is the better fit

### The app needs a real backend

A Ploy project describes its backend in the same file as its build:

```yaml
kind: dynamic
build: pnpm build
out: dist
assets:
  binding: ASSETS
  not_found_handling: single-page-application
  run_worker_first:
    - /api/*
db:
  DB: default
queue:
  TASKS: tasks
cron:
  DIGEST: "0 9 * * 1-5"
```

That is a Vite SPA with a worker serving `/api/*`, a SQLite database whose `.sql` migrations are applied on deploy, a queue for work that can wait, and a weekday-morning cron. Durable workflows (`workflow:`), managed auth (`auth:`), file storage, sandboxes, and the AI gateway (`ai: true`) are added the same way. One deployment, one preview URL per branch, one local emulator.

On Netlify, functions and scheduled functions are first-class, but a queue with retries, a durable workflow, and auth are things you assemble from a database provider and other services.

### You want to self-host

Ploy's source is public and the platform runs on your own servers with Docker Compose. Self-hosting is free, has no usage limits, and keeps code, environment variables, and databases inside your infrastructure. Netlify has no self-hosted offering.

### Flat pricing

Hosted Ploy is free for up to 3 repositories and 1 concurrent deployment; Pro is $10 per month with unlimited repositories and custom domains. There is no per-member charge. The AI gateway is part of the Pro plan. A price for model usage is not published yet.

## Where Netlify is the better fit

### Pure static sites with a big plugin ecosystem

For a documentation site or marketing site with no backend, Netlify's build plugins, forms, redirects, and years of community recipes are hard to beat. Ploy deploys static sites with three lines of `ploy.yaml`, but its ecosystem is smaller.

### You deploy from GitLab or Bitbucket

Ploy deploys from GitHub or from its own hosted Git (push with any client, no GitHub needed). Netlify connects to more Git providers directly.

### You want a managed-only service

If self-hosting is not interesting and you want the most familiar managed static host, Netlify is a safe choice.

## How to move a site from Netlify to Ploy

For a static site, add `kind: static`, `build`, and `out` to `ploy.yaml`, connect the repository, and push. Netlify's `_redirects` and `netlify.toml` are not read by Ploy, so routing rules move to the worker or to your framework's config. For a Next.js site, follow [Deploy Next.js on Ploy](/blog/deploy-nextjs-on-ploy).

What each Netlify piece becomes:

| On Netlify                     | On Ploy                                                                   |
| ------------------------------ | ------------------------------------------------------------------------- |
| `netlify.toml` build settings  | `kind`, `build`, and `out` in `ploy.yaml`                                 |
| Deploy Previews                | A preview URL for every non-production branch                             |
| Netlify Functions              | A [worker](/features/workers) with a `fetch` handler next to the frontend |
| Scheduled Functions            | [Cron triggers](/features/cron) under `cron:`                             |
| Background Functions           | [Queues](/features/queues) and [durable workflows](/features/workflows)   |
| Netlify Blobs                  | [File storage](/features/file-storage) and [state](/features/storage)     |
| Forms                          | A route in your worker that writes to a [database](/features/database)    |
| `_redirects` and rewrite rules | Routes in the worker or your framework's config                           |
| Environment variables          | Project settings in the Ploy dashboard                                    |

Move in this order: connect the repository and get a preview deployment working, port functions and scheduled jobs, copy environment variables, then add the domain to the Ploy project and repoint its DNS. The Netlify site keeps serving until the DNS change.

## Frequently Asked Questions

### Does Ploy have Deploy Previews like Netlify?

Yes. Every push to a non-production branch gets its own preview URL. A preview stays online when its branch is deleted; it is removed with the project. Commits with `[skip deploy]` are skipped.

### Does Ploy run Netlify Functions?

No. Ploy runs workers with a `fetch` handler, or framework servers such as Next.js and TanStack Start. Most function code ports to a `fetch` handler with small changes.

### Is there a form handling feature?

Not as a platform feature. Handle a form with a route in your worker and store it with the `db` binding, which takes about as many lines as configuring a form integration.

### Can I use a different database?

Yes. Bindings are optional; connect to any external database from your worker as usual.

## Get started

- **[Try Ploy free](https://meetploy.com/signup)**
- Read the [Ploy docs](https://docs.meetploy.com) and the [self-host guide](https://docs.meetploy.com/self-host)
- Next: [Deploy a React (Vite) app on Ploy](/blog/deploy-react-vite-app-on-ploy)
