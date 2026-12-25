# SEO content backlog

Internal document. Every page and article in the [SEO and GEO revamp plan](./seo-geo-plan.md), in production order. Volumes are Google US monthly searches from 2026-11-18; KD is DataForSEO keyword difficulty, `n/a` where the tool has no score. Combined volumes add singular and plural variants of the same query.

**Fit** says how well Ploy answers the query: _Strong_ (direct substitute or core feature), _Medium_ (covers the main job, not everything), _Stretch_ (partial; write only with an honest angle).

Each item names the feature pages it must link to. Each item needs one original artifact: a comparison table, working code, a pricing table with sources, or a diagram.

## Wave 0, week 1: foundation

Status: shipped in code, except Search Console and Bing verification (fix 14).

No content. The fourteen technical fixes in section 6 of the plan, including the new `/pricing` and `/about` pages.

## Wave 1, weeks 2 to 4: easiest commercial pages

Status: shipped in code (A1 to A6, C1 to C5, P1 to P4, U1 to U5).

### Alternatives pages (new section `/alternatives`)

Format: what the product is good at, why people leave, six to eight real alternatives with who each suits, a comparison table, FAQ. Ploy is one entry in the list, placed where it honestly belongs.

| ID  | URL                      | Primary keyword      | Volume | KD  | Fit    | Links to                                      |
| --- | ------------------------ | -------------------- | -----: | --- | ------ | --------------------------------------------- |
| A1  | `/alternatives/vercel`   | vercel alternatives  |  1,550 | n/a | Strong | self-hosting, auto-deploys, `/compare/vercel` |
| A2  | `/alternatives/supabase` | supabase alternative |  1,760 | n/a | Medium | database, auth, file-storage, workers         |
| A3  | `/alternatives/netlify`  | netlify alternatives |    640 | n/a | Strong | static-sites, workers, `/compare/netlify`     |
| A4  | `/alternatives/firebase` | firebase alternative |    640 | n/a | Medium | database, auth, storage, self-hosting         |
| A5  | `/alternatives/heroku`   | heroku alternatives  |    420 | 7   | Medium | auto-deploys, database, queues, cron          |
| A6  | `/alternatives/railway`  | railway alternative  |    420 | n/a | Medium | auto-deploys, database, self-hosting          |

### Comparison pages (existing section `/compare`)

Same data model as the three live pages in `apps/ui/src/lib/comparisons.ts`. Low volume, high intent, and the page an alternatives reader clicks next.

| ID  | URL                 | Primary keyword  | Fit    | Note                                                            |
| --- | ------------------- | ---------------- | ------ | --------------------------------------------------------------- |
| C1  | `/compare/railway`  | ploy vs railway  | Medium | Containers vs workers; be explicit about what Ploy does not run |
| C2  | `/compare/render`   | ploy vs render   | Medium | Same framing as Railway                                         |
| C3  | `/compare/heroku`   | ploy vs heroku   | Medium | Dynos and add-ons vs built-in services                          |
| C4  | `/compare/supabase` | ploy vs supabase | Medium | Postgres backend vs full serverless cloud                       |
| C5  | `/compare/firebase` | ploy vs firebase | Medium | Proprietary vs open source and self-hostable                    |

### Competitor pricing posts (blog, category Pricing)

Format: the plans in one table with source link and date, what the usage-based parts cost at three example workloads, common surprises, and a short "how Ploy prices the same thing" section from `pricing.ts`. Re-verify quarterly.

| ID  | Slug                        | Primary keyword | Volume | KD  | Also targets                                                        |
| --- | --------------------------- | --------------- | -----: | --- | ------------------------------------------------------------------- |
| P1  | `vercel-pricing-explained`  | vercel pricing  |  4,400 | 5   | vercel pro pricing 320, vercel cost 480, vercel hosting pricing 170 |
| P2  | `is-vercel-free`            | is vercel free  |  1,000 | 33  | vercel free tier 590, vercel hobby plan limits 40                   |
| P3  | `railway-pricing-explained` | railway pricing |  1,000 | 8   | railway free tier 210 (16), railway hobby 880 (5)                   |
| P4  | `netlify-pricing-explained` | netlify pricing |  1,000 | 34  | netlify free tier 140 (6), is netlify free 480 (24)                 |

### Upgrades to existing pages

| ID  | Page                                           | Change                                                                                                                                                                                                                                           |
| --- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| U1  | All 14 `/features/*` pages                     | Keyword-led title and description, answer-first intro, "How it works", limits table, FAQ with schema, links to guides, comparisons and docs. Order: database, workflows, sandboxes, auto-deploys, cron, queues, self-hosting, ai, then the rest. |
| U2  | `/blog/ploy-vs-vercel`, `-netlify`, `-lovable` | Retitle as migration guides ("Moving from Vercel to Ploy"), keep the URLs, link to `/compare/*` as the comparison.                                                                                                                               |
| U3  | `docs.meetploy.com/ai-skills`                  | Our only ranking page: #57 to #60 for `npx skills` (1,600), `npx skills add` (390), `ai sdk skills` (110). Add install and update sections that answer those queries literally, plus an FAQ.                                                     |
| U4  | `/blog/telegram-bot-on-ploy`                   | Retarget to `how to make a telegram bot` (1,600, KD 9 to 20): lead with BotFather setup, then the webhook, memory and cron parts that already exist.                                                                                             |
| U5  | `/blog/launch-app-with-database-included`      | Done, then reversed: S1 now owns `how to create a website with a database`, and the post links to it.                                                                                                                                            |

## Wave 2, weeks 5 to 8: use cases, frameworks, glossary

Status on 2026-12-25: shipped in code are S1, S5, S6 (as `/use-cases/mcp-server`), S7, F1, F2, and L7, plus five pages that were not in this list: `/use-cases/nextjs-background-jobs`, `/use-cases/coding-agents`, `/learn/build-a-web-app`, `/learn/cheap-database-hosting`, and `/learn/serverless-hosting`. S7 also covers B6. F3 waits, because the blog post already covers TanStack Start. Everything else is open; the order is in section 8a of the plan.

### Use-case pages (new section `/use-cases`)

Format: the problem in the searcher's words, the shortest working path on Ploy (config plus code), what it costs, limits, FAQ.

| ID  | URL                                           | Primary keyword                  | Volume | KD  | Fit    | Links to                                   |
| --- | --------------------------------------------- | -------------------------------- | -----: | --- | ------ | ------------------------------------------ |
| S1  | `/use-cases/website-with-database`            | hosting with database            |  1,600 | 18  | Strong | database, auto-deploys, auth               |
| S2  | `/use-cases/discord-bot-hosting`              | discord bot hosting              |  1,600 | 11  | Medium | workers, database, cron                    |
| S3  | `/use-cases/telegram-bot-hosting`             | telegram bot hosting             |     30 | n/a | Strong | workers, storage, cron; U4                 |
| S4  | `/use-cases/open-source-backend-as-a-service` | open source backend as a service |    390 | 11  | Strong | database, auth, file-storage, self-hosting |
| S5  | `/use-cases/backend-hosting`                  | backend hosting                  |    140 | 12  | Strong | workers, database, queues                  |
| S6  | `/use-cases/mcp-server-hosting`               | host mcp server                  |    140 | 9   | Strong | workers, auth, storage                     |
| S7  | `/use-cases/ai-agents`                        | ai agent infrastructure          |    110 | 7   | Strong | workflows, sandboxes, ai                   |
| S8  | `/use-cases/lovable-app-hosting`              | lovable hosting                  |    110 | 10  | Medium | auto-deploys, database; `/compare/lovable` |

Notes. S2 also targets `free discord bot hosting` (880, KD 3) and must state up front that it covers bots built on HTTP interactions, not bots that hold a gateway connection; build and deploy one before writing. S5 also targets `free node js hosting` (210, KD 4), `free backend hosting` (70, KD 12) and `api hosting` (110). S6 also targets `self host mcp server` (110, KD 9), `remote mcp server` (320, KD 18) and `mcp server hosting` (90, KD 20). S7 also targets `how to deploy ai agent` (90, KD 11) and `ai agent hosting` (70, KD 10).

### Framework pages (new section `/deploy`)

| ID  | URL                      | Primary keyword        | Volume | KD  | Also targets                                             |
| --- | ------------------------ | ---------------------- | -----: | --- | -------------------------------------------------------- |
| F1  | `/deploy/nextjs`         | nextjs hosting         |    210 | 37  | free nextjs hosting 20 (6), nextjs without vercel 10 (2) |
| F2  | `/deploy/react`          | react hosting          |     90 | 1   | react js hosting 90 (6), deploy react app 110 (31)       |
| F3  | `/deploy/tanstack-start` | tanstack start hosting |     20 | n/a | Early on a growing framework (brand term 4,400)          |
| F4  | `/deploy/astro`          | astro hosting          |     50 | 23  | Static output only; add an example to `examples/` first  |

### Glossary (new section `/learn`)

Format: a two-sentence definition, how it works with a diagram or code, when to use it and when not, how Ploy implements it (one short section), related terms.

| ID  | URL                           | Primary keyword       | Volume | KD  | Links to        |
| --- | ----------------------------- | --------------------- | -----: | --- | --------------- |
| L1  | `/learn/mcp-server`           | what is an mcp server |  9,900 | 20  | S6, workers     |
| L2  | `/learn/ai-sandbox`           | ai sandbox            |  1,600 | 13  | sandboxes       |
| L3  | `/learn/webhook-vs-api`       | webhook vs api        |  1,300 | 7   | workers, queues |
| L4  | `/learn/key-value-store`      | key value store       |    880 | 17  | storage         |
| L5  | `/learn/message-queue`        | message queue         |    880 | 22  | queues          |
| L6  | `/learn/backend-as-a-service` | backend as a service  |    720 | 8   | S4              |
| L7  | `/learn/serverless-database`  | serverless database   |    590 | 13  | database        |
| L8  | `/learn/workflow-engine`      | workflow engine       |    480 | 19  | workflows       |
| L9  | `/learn/edge-functions`       | edge functions        |    390 | 12  | workers         |
| L10 | `/learn/durable-execution`    | durable execution     |    260 | 7   | workflows       |

### Comparison and pricing posts (blog)

Third-party comparisons: Ploy is not one of the two products. The post is a fair comparison; Ploy appears in one closing section as a third option with a link to the relevant alternatives page.

| ID  | Slug                         | Primary keyword          | Volume | KD  | Top-10 links | Links to                       |
| --- | ---------------------------- | ------------------------ | -----: | --- | -----------: | ------------------------------ |
| H1  | `netlify-vs-vercel`          | netlify vs vercel        |  1,440 | n/a |            2 | A1, A3                         |
| H2  | `render-vs-railway`          | render vs railway        |    780 | 4   |           23 | A6, C1, C2                     |
| H3  | `railway-vs-vercel`          | railway vs vercel        |    650 | n/a |          n/a | A1, A6                         |
| H4  | `sqlite-vs-postgres`         | sqlite vs postgres       |    210 | n/a |            1 | database, L7                   |
| H5  | `tanstack-start-vs-nextjs`   | tanstack start vs nextjs |    170 | n/a |            4 | F1, F3                         |
| P5  | `render-pricing-explained`   | render pricing           |  1,900 | 30  |          670 | C2; render free tier 210       |
| P6  | `supabase-pricing-explained` | supabase pricing         |  4,400 | 5   |          141 | A2, C4; supabase free tier 720 |
| P7  | `fly-io-pricing-explained`   | fly.io pricing           |    590 | n/a |            5 | fly.io free tier 260 (9)       |

### New feature pages and subpages

| ID  | URL                                          | Why                                                         |
| --- | -------------------------------------------- | ----------------------------------------------------------- |
| N1  | `/features/email`                            | Shipped 2026-10-31, no marketing page                       |
| N2  | `/features/analytics`                        | Web and product analytics are documented, no marketing page |
| N3  | `/features/agent-sdk`                        | Core to the agent positioning, docs only today              |
| N4  | `/features/service-bindings`                 | Has a blog post and changelog entry, no feature page        |
| N5  | `/features/auto-deploys/preview-deployments` | The most asked-about deploy capability; GEO definition page |
| N6  | `/features/auto-deploys/rollbacks`           | Sales question                                              |
| N7  | `/features/auto-deploys/skew-protection`     | `version skew` is small but rising; few good explanations   |
| N8  | `/features/auto-deploys/monorepos`           | Sales question                                              |
| N9  | `/features/database/migrations`              | Differentiator: migrations from git                         |
| N10 | `/features/database/sql-editor`              | Dashboard capability with screenshots                       |
| N11 | `/features/database/query-insights`          | Dashboard capability with screenshots                       |
| N12 | `/features/cron/timers`                      | Durable timers are distinct from cron and unexplained       |

## Wave 3, weeks 9 to 12: gallery, tools, adjacent topics

### Templates gallery (new section `/templates`)

Built from `examples/`. Each page: what it is, the `ploy.yaml`, a Deploy to Ploy button, the docs link. Section target: `nextjs templates` (880, KD 13) and `nextjs template` (720, KD 13) on the hub.

T1 to T12: `nextjs-db`, `nextjs-auth`, `nextjs-queue`, `nextjs-workflow`, `nextjs-cron`, `tanstack-start`, `vite-full`, `ai-streaming`, `agent-sdk-e2e` (as "agent starter"), `sandbox-simple`, `db-drizzle`, `start-complete`.

### Tool

| ID  | URL           | Primary keyword | Volume | KD  | Also targets                                                 |
| --- | ------------- | --------------- | -----: | --- | ------------------------------------------------------------ |
| X1  | `/tools/cron` | cron job editor |    720 | 24  | cron job translator 390 (10), cron job every 5 minutes 1,000 |

### Adjacent-topic posts (blog)

The topic is the reader's problem, not Ploy. Ploy appears as the implementation used in the examples and in one closing section.

| ID  | Slug                                | Primary keyword          | Volume | KD     | Refers to                            |
| --- | ----------------------------------- | ------------------------ | -----: | ------ | ------------------------------------ |
| B1  | `stripe-webhooks-reliable-handling` | stripe webhook           |  1,900 | 21     | queues, workflows                    |
| B2  | `claude-code-sandbox`               | claude code sandbox      |  1,300 | 15     | sandboxes, L2                        |
| B3  | `cron-job-every-5-minutes`          | cron job every 5 minutes |  1,000 | 2 to 9 | cron, X1                             |
| B4  | `build-mcp-server-typescript`       | node js mcp server       |    720 | 3      | S6, L1; custom mcp server 1,000 (24) |
| B5  | `cron-jobs-in-nodejs`               | cron job nodejs          |    390 | 10     | cron; node cron 320 (9)              |
| B6  | `deploy-ai-agent-to-production`     | how to deploy ai agent   |     90 | 11     | S7; build ai agent 1,900 (23)        |
| B7  | `self-hosted-ai-agents`             | self-hosted ai agents    |  3,600 | n/a    | self-hosting, S7                     |
| H6  | `vite-vs-nextjs`                    | vite vs nextjs           |    880 | n/a    | F1, F2                               |
| H7  | `coolify-vs-dokploy`                | coolify vs dokploy       |    280 | n/a    | self-hosting, A1                     |
| H8  | `vercel-vs-cloudflare`              | vercel vs cloudflare     |    650 | n/a    | Approved (decision 1)                |

### Glossary, second batch

| ID  | URL                               | Primary keyword          | Volume | KD  |
| --- | --------------------------------- | ------------------------ | -----: | --- |
| L11 | `/learn/webhook`                  | what is a webhook        |  8,100 | 38  |
| L12 | `/learn/cron-job`                 | what is a cron job       |  2,900 | 32  |
| L13 | `/learn/paas`                     | what is paas             |  2,400 | 26  |
| L14 | `/learn/byoc`                     | byoc                     |  2,400 | 2   |
| L15 | `/learn/llm-gateway`              | llm gateway              |  1,900 | 41  |
| L16 | `/learn/webhook-vs-websocket`     | webhook vs websocket     |    390 | 3   |
| L17 | `/learn/openai-compatible-api`    | openai compatible api    |    390 | 26  |
| L18 | `/learn/serverless-functions`     | serverless functions     |    390 | 37  |
| L19 | `/learn/zero-downtime-deployment` | zero downtime deployment |     90 | 11  |
| L20 | `/learn/preview-deployments`      | preview deployments      |     20 | n/a |

L11, L12, L15 and L18 are hard terms scheduled late on purpose: they are the hub pages the easier glossary entries link up to.

### Remaining alternatives, comparisons, use cases, subpages

| ID  | URL                        | Primary keyword        | Volume | KD  | Fit                   |
| --- | -------------------------- | ---------------------- | -----: | --- | --------------------- |
| A7  | `/alternatives/lovable`    | lovable alternative    |    590 | n/a | Medium                |
| A8  | `/alternatives/render`     | render alternatives    |    220 | n/a | Medium                |
| A9  | `/alternatives/replit`     | replit alternative     |  1,600 | n/a | Stretch               |
| A10 | `/alternatives/openrouter` | openrouter alternative |  1,760 | n/a | Stretch               |
| C6  | `/compare/fly-io`          | ploy vs fly.io         |    n/a | n/a | Medium                |
| C7  | `/compare/coolify`         | ploy vs coolify        |    n/a | n/a | Strong                |
| C8  | `/compare/dokploy`         | ploy vs dokploy        |    n/a | n/a | Strong                |
| C9  | `/compare/cloudflare`      | ploy vs cloudflare     |    n/a | n/a | Approved (decision 1) |
| S9  | `/use-cases/cron-jobs`     | cron job hosting       |    n/a | n/a | Strong                |
| S10 | `/use-cases/webhooks`      | webhook handler        |    n/a | n/a | Strong                |
| F5  | `/deploy/vue`              | vue hosting            |    n/a | n/a | Medium                |

Subpages N13 to N18: `/features/auth/passkeys`, `/features/auth/social-login`, `/features/auth/hosted-pages`, `/features/queues/retries-and-dead-letters`, `/features/workflows/step-retries`, `/features/static-sites/custom-domains`.

A9 and A10 are approved (decision 3 in the plan), with an honest angle. A9 is framed as "where to host what you built on Replit"; A10 must state plainly that model access is bound to a deployment rather than offered as a standalone API.

## Parked

Good numbers, not scheduled. Revisit after day 90.

| Keyword                                                         |        Volume | KD       | Why parked                                                          |
| --------------------------------------------------------------- | ------------: | -------- | ------------------------------------------------------------------- |
| supabase vs firebase                                            |         1,000 | 1        | Easy, but neither is our closest competitor                         |
| nextjs vs react                                                 |         2,400 | 3        | Beginner audience, far from purchase                                |
| replit vs lovable                                               |         1,000 | n/a      | Builder tools; only relevant with a hosting angle                   |
| drizzle vs prisma                                               |           870 | n/a      | Developer audience, weak link to Ploy                               |
| agent skills                                                    |         9,900 | 34       | +817% in a year; start with U3, add a post if it moves              |
| cursor vs claude code                                           |         8,100 | 2        | Huge and easy, off-topic; brand risk of looking like a content farm |
| open source ai agent                                            |         9,900 | 19       | Listicle intent; needs a real point of view                         |
| what is vibe coding                                             |        60,500 | 38       | Top of funnel, hard                                                 |
| docker hosting, n8n hosting, openclaw hosting, rails deployment |    390 to 720 | 1 to 18  | Ploy does not run these workloads                                   |
| workerd                                                         |        22,200 | 38       | Excluded by the public content rule                                 |
| host website free, static site hosting, ai gateway              | 880 to 12,100 | 52 to 74 | Too hard for a new domain                                           |
