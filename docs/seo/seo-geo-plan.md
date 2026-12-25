# SEO and GEO revamp plan

Internal document. Scope is on-site work only: site architecture, on-page, structured data, content. Off-site work (links, community, directories) is listed at the end as a later extension.

- Research date: 2026-11-18. Sections 1, 8a, and 10a updated 2026-12-25
- Data: DataForSEO Labs, Google US, English, desktop. Raw exports are in [`data/`](./data).
- Companion: [`content-backlog.md`](./content-backlog.md) holds every page and article to produce, with keyword, volume and wave.

Volumes are US monthly searches. KD is DataForSEO keyword difficulty (0 to 100); `n/a` means the tool has no score, which usually signals a young or thin SERP. "Top-10 links" is the average number of referring domains pointing at the ten pages currently ranking, the best single signal for how easy a query is.

## 1. Where we are

| Metric                                |             2026-11-18 |         2026-12-25 |
| ------------------------------------- | ---------------------: | -----------------: |
| Keywords ranking in Google US top 100 |                      9 |                  7 |
| Keywords in the top 10                |                      0 |                  0 |
| Estimated organic visits per month    |                about 2 |            about 2 |
| Referring domains to the homepage     |                     64 |                 92 |
| URLs in the two sitemaps              | 41 (meetploy.com only) |          66 and 77 |
| Of these, seen in a `site:` query     |           not measured |          54 and 34 |
| Mentions in ChatGPT and AI Overviews  |                      0 | not measured again |

Positions, both hosts ([`data/our-rankings.csv`](./data/our-rankings.csv)):

| Keyword                  | Volume | November | December | Page                  |
| ------------------------ | -----: | -------: | -------: | --------------------- |
| ropilot coding agent     |     20 |       11 |       11 | docs `/ai-skills`     |
| ai sdk openai compatible |    170 |     none |       25 | `/features/ai`        |
| ploy app                 |     40 |       28 |       28 | `/`                   |
| durable workflows        |    140 |       73 |       50 | `/features/workflows` |
| npx skills               |  1,900 |       60 |       54 | docs `/ai-skills`     |
| cron trigger             |    110 |     none |       57 | docs `/workers/cron`  |
| npx skills add           |    390 |       58 |       61 | docs `/ai-skills`     |

Lost since November: `de ploy` (18), `ploy website` (31), `ai sdk skills` (59), `npx skills update` (57).

**Did wave 1 move anything?** It is too early to say. The pages have been live since 2026-12-01, 24 days at the time of this reading, and the ranking database refreshes only every few weeks. What the data shows:

- Google knows the wave 1 pages. All wave 1 sections turn up in the `site:` query. Missing from it on meetploy.com: `/about`, four blog posts, and seven changelog entries. A `site:` query is a hint and not a full index report; Search Console has the real number.
- The two feature pages rewritten in wave 1 are the two that moved: `/features/ai` is new at 25 and `/features/workflows` went from 73 to 50.
- None of the alternatives, comparison, or pricing pages ranks yet. They were live for three weeks on a site with few links.
- In 24 result pages checked live, we appear for `meetploy` (1) and `open source vercel alternative` (17). Google's AI Overview for `serverless cron jobs` cites docs `/workers/cron` as its second source. That is our first seen citation, and it is a docs page.
- For the plain word `ploy` we are not in the top 20. Dictionaries hold it.

### What an agent sees

Read on 2026-12-25 without JavaScript. "Tokens" is the visible text divided by four.

| Page                                   |   HTML | Text tokens |  h1 | Link to a markdown version |
| -------------------------------------- | -----: | ----------: | --: | -------------------------- |
| vercel.com/docs/cron-jobs              | 719 KB |       1,825 |   1 | yes                        |
| neon.com/docs/guides/nextjs            | 819 KB |       6,068 |   1 | yes                        |
| render.com/docs/cronjobs               | 335 KB |       1,779 |   1 | yes                        |
| nextjs.org background jobs guide       | 864 KB |       3,320 |   1 | yes                        |
| supabase.com/pricing                   | 411 KB |       5,128 |   1 | yes                        |
| meetploy.com/features/database, before | 137 KB |       1,504 |   1 | no                         |
| docs.meetploy.com/databases, before    | 435 KB |       4,171 |   2 | no                         |

What was wrong on our side before this change:

- `.md` answered 404 on the docs, and no page told an agent that a markdown version exists. Vercel, Neon, Supabase, Render, Railway, Netlify, and Upstash all do.
- Our `llms.txt` files were lists of links. Neon and Render start with commands and common tasks.
- Commands failed when copied: the skill install and every link into the source repository.
- The answers in the FAQ of the homepage and `/enterprise` were not in the HTML until a reader opened them.

### What the pages that rank do and ours did not

| Query group                             | Who ranks                                                  | What their page has                                                  |
| --------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------- |
| nextjs hosting, react hosting           | vercel.com, netlify.com, nextjs.org, render.com, Reddit    | One page per framework with a command and a config                   |
| nextjs background jobs                  | vercel.com, nextjs.org, dbos.dev, inngest.com, upstash.com | A complete example, not a feature list                               |
| cheap database hosting                  | Reddit, small list sites, a GitHub gist                    | Prices side by side. No vendor page compares fairly at the same size |
| host mcp server                         | AWS, Google Cloud, Cloudflare, Microsoft docs              | Step by step with full code                                          |
| serverless database, serverless hosting | AWS, Cloudflare, CockroachDB, GeeksforGeeks                | A definition in the first lines, then drawbacks                      |
| how to deploy ai agent                  | OpenAI, IBM, Reddit, blaxel.ai                             | Long guides, few with code that runs                                 |

The site is technically sound (canonicals, sitemap, robots with AI crawlers allowed, Organization, SoftwareApplication, FAQPage and BreadcrumbList schema, a docs `llms.txt`). The gap is breadth: there are too few pages, and the pages that exist target phrases nobody searches.

## 2. Competitive landscape

| Domain         | Ranking keywords | Est. visits/mo | Top-10 keywords | ChatGPT mentions | AI Overview mentions |
| -------------- | ---------------: | -------------: | --------------: | ---------------: | -------------------: |
| vercel.com     |            9,684 |         40,147 |           2,995 |              291 |                2,292 |
| supabase.com   |            3,076 |         17,965 |           1,326 |                — |                    — |
| netlify.com    |           12,747 |         13,056 |           1,963 |              138 |                1,073 |
| railway.com    |            4,457 |         12,723 |             941 |               85 |                  705 |
| northflank.com |            5,163 |          6,390 |           2,343 |               97 |                2,273 |
| heroku.com     |            4,082 |          6,386 |             963 |              127 |                1,216 |
| fly.io         |           21,494 |          5,407 |           1,293 |               25 |                  459 |
| render.com     |            2,581 |          4,409 |             656 |               60 |                  787 |
| encore.dev     |            1,664 |          4,128 |             489 |                — |                    — |
| inngest.com    |              401 |          2,813 |             157 |                — |                    — |
| sevalla.com    |              128 |          1,476 |              42 |                — |                    — |
| dokploy.com    |              812 |          1,085 |             190 |                5 |                  265 |
| coolify.io     |              713 |          1,069 |             134 |                4 |                   98 |
| zeabur.com     |              667 |            563 |             126 |                — |                    — |
| koyeb.com      |              712 |            282 |             118 |                — |                    — |
| meetploy.com   |                9 |              2 |               0 |                0 |                    0 |

Full list of 36 domains: [`data/competitor-domains.csv`](./data/competitor-domains.csv).

Realistic 6 to 12 month peer group: dokploy, coolify, zeabur, koyeb (600 to 800 keywords, 300 to 1,100 visits). They got there with a blog and docs, not with authority.

### What actually drives their traffic

Non-brand keywords where each competitor ranks in the top 10 with KD at or below 35 ([`data/competitor-easy-rankings.csv`](./data/competitor-easy-rankings.csv)) show six repeatable page types:

| Page type                           | Who does it                          | Examples that rank                                                                                                                                               |
| ----------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Alternatives pages                  | Sevalla, Dokploy, Encore, Northflank | `/vercel-alternative` (#7), `/railway-cloud-alternative` (#6), `/blog/netlify-alternatives` (#4), `/blog/heroku-alternatives` (#4), `firebase alternatives` (#1) |
| Third-party "X vs Y" articles       | Render, Encore, Dokploy              | `railway vs vercel` (#5), `railway vs render` (#5), `drizzle vs prisma` (#7), `caddy vs traefik` (#4)                                                            |
| "What is X" explainers              | Northflank, Dokploy, Vercel, Inngest | one sandbox explainer ranking for `what sandbox` (4,400), `ai sandbox` (#2, 1,600), `byoc` (2,400), `durable execution` (#4), Vercel's `/i/what-is-*` pages      |
| Framework and runtime landing pages | Heroku, Render, Koyeb                | `node hosting` (#3), `rails deployment` (#1 to #4), `docker hosting`, `free static hosting` (#5)                                                                 |
| Template gallery                    | Railway                              | `/deploy/<template>` pages: `agent zero` (12,100), `n8n mcp` (1,900), `lightrag` (1,600), hundreds more                                                          |
| Adjacent developer content          | Trigger.dev, Qovery, Inngest, E2B    | `claude code sandbox` (1,300), `cursor cloud agents` (1,900), `claude worktrees` (720), `node worker threads`, `tanstack start vs nextjs` (#6)                   |

Northflank is the case to copy for GEO: with one sixth of Vercel's traffic it earns the same number of AI Overview mentions (2,273 vs 2,292), entirely from explainer, "best X" and alternatives articles.

## 3. Five findings that shape the plan

1. **Our product phrases have no search volume.** `self hosted vercel alternative` 10, `open source vercel alternative` 20, `serverless cron jobs` 10, `deploy tanstack start` no data, `host nextjs app` 10, `preview deployments` 20, `git push deploy` 10. Feature pages convert; they cannot be the traffic source. Traffic has to come from comparison, use-case and educational pages that link into them.
2. **Alternatives and "vs" SERPs are wide open.** The pages ranking for them have almost no links: `vercel alternatives` (1,440/mo combined) top-10 links 4; `openrouter alternative` 1; `replit alternative` 1; `lovable alternative` 0; `netlify vs vercel` 2; `vercel vs cloudflare` 1; `sqlite vs postgres` 1; `coolify vs dokploy` 2; `vite vs nextjs` 3; `firebase alternative` 6. Sampled results are dominated by thin aggregator sites. These are the fastest commercial wins.
3. **Competitor pricing is high-volume and low-difficulty.** `vercel pricing` 4,400 (KD 5), `supabase pricing` 4,400 (KD 5), `render pricing` 1,900, `railway pricing` 1,000 (KD 8), `netlify pricing` 1,000, `is vercel free` 1,000, `cloudflare workers pricing` 880, `fly.io pricing` 590 (top-10 links 5). The vendor owns #1; positions 2 to 5 are held by small blogs.
4. **Agent infrastructure terms are growing fastest and we already rank for one.** Year over year: `agent skills` 9,900 (+817%), `durable objects` 590 (+387%), `daytona sandbox` 720 (+319%), `openrouter alternatives` 880 (+310%), `sandbox for ai agents` (+300%), `ai coding agent` 8,100 (+238%), `e2b sandbox` 880 (+126%), `ai agent infrastructure` 110 (+100%, KD 7).
5. **AI Overviews are on almost every relevant query.** 37 of 38 sampled SERPs carry one ([`data/serp-snapshots.csv`](./data/serp-snapshots.csv)). Cited sources are Reddit, YouTube, GitHub, and vendor comparison pages from sites our size (sevalla.com, coolify.io, dokploy.com, encore.dev, render.com). Being cited is achievable with the same pages that rank.

## 4. Keyword universe

The cleaned export has 1,147 keywords ([`data/keywords.csv`](./data/keywords.csv)). Clusters that matter, with the head terms:

| Cluster                 | Head terms (volume / KD)                                                                                                                                                                    | Ease   | Ploy page type         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------- |
| Alternatives            | vercel alternatives 720+720, supabase alternative 880, openrouter alternative 880, replit alternative 720, lovable alternative 590, netlify 320, firebase 320, heroku 210 (7), railway 210  | Easy   | `/alternatives/*`      |
| Head-to-head            | netlify vs vercel 720+720, railway vs vercel 390+260, render vs railway 390+390 (4), vercel vs cloudflare 390+260, supabase vs firebase 1,000 (1), vite vs nextjs 880                       | Easy   | Blog, Comparisons      |
| Competitor pricing      | vercel pricing 4,400 (5), supabase pricing 4,400 (5), render pricing 1,900 (30), railway pricing 1,000 (8), netlify pricing 1,000 (34), is vercel free 1,000 (33)                           | Easy   | Blog, Pricing          |
| Hosting with a database | hosting with database 1,600 (18), free hosting with database 320 (33), free database hosting 320 (33), website with database 70 (10) plus about ten variants at 70 (3)                      | Easy   | `/use-cases/*`         |
| Bot hosting             | host discord bot 1,600 (11), free discord bot hosting 880 (3), how to make telegram bot 1,600 (9 to 20)                                                                                     | Easy   | `/use-cases/*`, guides |
| Backend hosting         | backend as a service 720 (8), open source backend as a service 390 (11), node hosting 480 (22), free node js hosting 210 (4), backend hosting 140 (12), web app hosting 320 (28)            | Easy   | `/use-cases/*`         |
| Cron and scheduling     | what is a cron job 2,900 (32), cron job every 5 minutes 1,000 (2 to 9), cron job editor 720 (24), cron job nodejs 390 (10), node cron 320 (9), vercel cron jobs 260 (6 to 15)               | Medium | `/learn`, guide, tool  |
| Webhooks                | what is a webhook 8,100 (38), stripe webhook 1,900 (21), webhook vs api 1,300 (7), webhook vs websocket 390 (3), stripe webhook secret 390 (16)                                             | Medium | `/learn`, guides       |
| MCP servers             | what is an mcp server 9,900 (20), custom mcp server 1,000 (24), node js mcp server 720 (3), remote mcp server 320 (18), host mcp server 140 (9), self host mcp server 110 (9)               | Medium | `/learn`, `/use-cases` |
| Sandboxes               | ai sandbox 1,600 (13), claude code sandbox 1,300 (15), agent sandbox 880 (32), e2b sandbox 880 (25), daytona sandbox 720 (15), ai agent sandbox 210 (32)                                    | Medium | Feature, `/learn`      |
| Workflows and queues    | message queue 880 (22), workflow engine 480 (19), durable execution 260 (7), open source workflow engine 210 (20), task queue 170 (15), durable workflows 110 (25)                          | Medium | Feature, `/learn`      |
| Serverless data         | serverless database 590 (13), key value store 880 (17), sqlite vs postgres 210, sqlite cloud 110 (23), sqlite hosting 90 (20), hosted sqlite 70 (30)                                        | Medium | Feature, `/learn`      |
| AI gateway              | ai gateway 2,900 (53), llm gateway 1,900 (41), llm router 720 (22), open source ai gateway 480 (28), openai compatible api 390 (26)                                                         | Hard   | Feature, `/learn`      |
| Agents                  | open source ai agent 9,900 (19), ai coding agent 8,100 (24), how to build an ai agent 2,900 (31), ai agent infrastructure 110 (7), how to deploy ai agent 90 (11), ai agent hosting 70 (10) | Mixed  | `/use-cases`, guides   |
| Frameworks              | nextjs templates 880 (13), nextjs hosting 210 (37), react hosting 90 (1), deploy react app 110 (31), deploy from github 590 (16), astro hosting 50 (23)                                     | Mixed  | `/deploy/*`, templates |
| Generic hosting         | host website free 12,100 (52), static site hosting 880 (74), app hosting 880 (38), web hosting free 12,100 (70)                                                                             | Hard   | Not targeted           |

Ease tiers used throughout:

- **Easy**: KD 15 or lower, or no KD and top-10 links under 15, and the intent matches something Ploy does. Expect movement 4 to 8 weeks after indexing.
- **Medium**: KD 15 to 30. Two to four months, needs a hub and internal links.
- **Hard**: KD above 30 or the SERP is owned by hyperscalers and vendors. Only as a long-term pillar; do not schedule early.

## 5. Site architecture

Today: `/`, `/features`, `/features/[slug]` (14), `/compare`, `/compare/[slug]` (3), `/blog`, `/changelog`, `/legal`. Target:

| Section                  | Purpose                                              | Pages at 90 days | Source of truth                                           |
| ------------------------ | ---------------------------------------------------- | ---------------: | --------------------------------------------------------- |
| `/pricing`               | Indexable pricing page (currently a homepage anchor) |                1 | `apps/ui/src/lib/pricing.ts`                              |
| `/features/[slug]`       | Product capability, conversion                       |               18 | `features/[slug]/_data/features.tsx`                      |
| `/features/[slug]/[sub]` | One capability in depth                              |               14 | new `subpages` field on `FeatureInfo`                     |
| `/compare/[slug]`        | "Ploy vs X", bottom of funnel                        |               12 | `apps/ui/src/lib/comparisons.ts`                          |
| `/alternatives/[slug]`   | "X alternatives", honest ranked list                 |               10 | new `apps/ui/src/lib/alternatives.ts`, reuses comparisons |
| `/use-cases/[slug]`      | "How do I host/run X", mid funnel                    |               10 | new data file, same pattern as features                   |
| `/deploy/[framework]`    | Framework landing pages                              |                5 | new data file, links to docs and templates                |
| `/learn/[slug]`          | "What is X" glossary and concept explainers          |               20 | new `learn` content collection (markdown)                 |
| `/templates/[slug]`      | Gallery built from `examples/` with Deploy to Ploy   |               12 | generated from `examples/*/ploy.yaml` plus metadata       |
| `/tools/cron`            | Cron expression editor                               |                1 | client component                                          |
| `/blog/[slug]`           | Guides, comparisons of third parties, pricing, news  |               36 | `apps/ui/src/content/blog`                                |
| `/about`                 | Entity page: what Ploy is, who builds it             |                1 | static                                                    |

Rules:

- One primary keyword per URL. `/compare/x` owns "ploy vs x"; `/alternatives/x` owns "x alternatives"; the blog never targets either.
- Every non-feature page links to at least two feature pages and one docs page. Every feature page links to its guides, its comparison pages, its use cases and its docs.
- Hubs (`/features`, `/compare`, `/alternatives`, `/use-cases`, `/learn`, `/templates`) list every child and are linked from the footer.
- No page ships without a unique angle and at least one code sample, table or number that is not on any other page. No mass-generated pages.

### Feature pages and subpages

Existing feature pages are about 400 words with no FAQ and no links to guides. Each gets: a keyword-led title and description, an answer-first opening paragraph, a "How it works" section, a limits and pricing table, an FAQ with FAQPage schema, and "Guides", "Compare" and "Use cases" link blocks.

| Feature page             | Retarget to (volume / KD)                                                               | Subpages                                                           |
| ------------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `/features/auto-deploys` | deploy from github 590 (16), git deployments 590 (13), auto deploy 390                  | `preview-deployments`, `rollbacks`, `skew-protection`, `monorepos` |
| `/features/workers`      | serverless functions 390 (37), serverless hosting 50 (22), edge functions 390 (12)      | none                                                               |
| `/features/static-sites` | free static site hosting 590 (30 to 33)                                                 | `custom-domains`                                                   |
| `/features/database`     | serverless database 590 (13), sqlite hosting 90 (20), sqlite cloud 110 (23)             | `migrations`, `sql-editor`, `query-insights`                       |
| `/features/queues`       | message queue service 170 (18), task queue 170 (15), job queue 210 (27)                 | `retries-and-dead-letters`                                         |
| `/features/workflows`    | durable workflows 110 (25), durable execution 260 (7), workflow engine 480 (19)         | `step-retries`                                                     |
| `/features/cron`         | cron job nodejs 390 (10), vercel cron jobs 260                                          | `timers`                                                           |
| `/features/storage`      | key value store 880 (17)                                                                | none                                                               |
| `/features/sandboxes`    | agent sandbox 880 (32), ai agent sandbox 210 (32); `ai sandbox` belongs to `/learn`     | none until volume appears                                          |
| `/features/ai`           | open source ai gateway 480 (28), openai compatible api 390 (26), llm gateway 1,900 (41) | none                                                               |
| `/features/auth`         | clerk alternative 70, next.js auth 390 (65, long term)                                  | `passkeys`, `social-login`, `hosted-pages`                         |
| `/features/self-hosting` | open source paas 50 (35), vercel open source 90 (39), self hosted paas                  | none                                                               |

New feature pages for things that have shipped but have no page: `email` (changelog 2026-10-31), `analytics` (web and product analytics are documented), `agent-sdk`, `service-bindings`.

Subpages are only created where a sales question or a query exists. Fourteen are listed; do not add more for symmetry.

## 6. Technical and on-page fixes (wave 0)

Ordered by impact. File paths are in `apps/ui`.

1. **Add `/pricing`.** `meetploy.com/pricing` returns 404; pricing exists only as `/#pricing` and `/pricing.md`. Create `src/app/pricing/page.tsx` from `PRICING_PLANS`, with Offer schema, a pricing FAQ and links to the competitor pricing posts. Point the navbar link at it and add it to `sitemap.ts`.
2. **Add a root `llms.txt`.** `meetploy.com/llms.txt` returns 404 (the docs site has one, and `pricing.ts` already documents itself as its source). Generate it in `src/app/llms.txt/route.ts` from `featureData`, `comparisons`, the blog collection and `PRICING_PLANS`, and link to the docs `llms.txt`.
3. **Cache marketing pages.** `export const dynamic = "force-dynamic"` in `src/app/layout.tsx` makes every marketing response `private, no-cache, no-store` with a 0.4 to 0.5 s time to first byte. Move the dynamic requirement into the dashboard segment so `/`, `/features/*`, `/compare/*`, `/blog/*` and the new sections can be static or revalidated. Use the `core-web-vitals` skill.
4. **Fix the hero's server-rendered state.** Hero blocks are emitted with `opacity:0; filter:blur(12px)` and only become visible after hydration, which delays LCP on the page that matters most. Render them visible by default.
5. **Homepage title and H1.** Title is `Ploy — The open serverless cloud`; H1 is `Deploy anything. Own everything.` Neither contains a phrase people search. Proposed title: `Ploy: open-source serverless cloud and Vercel alternative` (55 characters). Keep the H1, and make the subhead a literal definition ("Ploy is an open-source serverless cloud...").
6. **Own the brand SERP.** `ploy app` #28 and `ploy website` #31. Add `alternateName` (`Ploy Cloud`, `meetploy`) to the Organization schema, add `/about`, and use "Ploy" with the category noun in titles of hub pages.
7. **Per-page SEO fields on features.** Add optional `seoTitle`, `seoDescription`, `faq`, `guides`, `subpages` to `FeatureInfo`. The current pattern `{title} — {tagline} | Ploy` produces titles like `Workers — Serverless runtime for apps and agents | Ploy` with no query in them.
8. **Resolve blog and compare overlap.** `/blog/ploy-vs-vercel`, `/blog/ploy-vs-netlify` and `/blog/ploy-vs-lovable` target the same query as `/compare/*`. Retitle the posts to migration guides ("Moving from Vercel to Ploy") and keep `/compare/*` as the canonical "vs" page. Their FAQ sections should also emit FAQPage schema.
9. **Blog metadata.** `dateModified` is hard-coded to the publish date and there is no author. Add `updated` and `author` to the blog schema in `content-collections.ts` and emit a Person author. Add "last reviewed" dates to compare and alternatives pages; freshness matters for both rankings and LLM citation.
10. **Sitemap.** Add `lastModified` to feature, compare and static routes, and add every new section.
11. **Footer.** Link every feature, comparison, alternatives page, use case and the top guides from the footer so nothing is more than two clicks from the homepage.
12. **Markdown mirrors.** Extend the `/pricing.md` pattern to `/features/[slug].md`, `/compare/[slug].md` and `/alternatives/[slug].md` and list them in `llms.txt`.
13. **Robots.** Add `Perplexity-User`, `meta-externalagent`, `Amazonbot`, `DuckAssistBot`, `MistralAI-User` and `CCBot` to `AI_CITATION_AGENTS` in `src/app/robots.ts`.
14. **Search Console and Bing Webmaster Tools.** Verify a domain property covering `meetploy.com` and `docs.meetploy.com`, submit both sitemaps, and request recrawl of the homepage: Google's stored snippet still shows the previous positioning ("Deploy like Vercel. Own your infrastructure."). Bing matters because ChatGPT search draws on it.

Docs stay on `docs.meetploy.com` for now. `meetploy.com/docs` also serves them with a canonical to the subdomain, which is correct. Moving docs to the subfolder would consolidate authority but is a separate project.

## 7. GEO: getting cited by AI answers

Baseline is zero mentions in both ChatGPT and Google AI Overviews. What the models cite for our topics ([`data/llm-citations.csv`](./data/llm-citations.csv)):

| Topic              | Most cited sources                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------- |
| heroku alternative | dokploy.com, render.com, github.com, testdriven.io, reddit.com, youtube.com                  |
| open source paas   | caprover.com, dokku.com, dokploy.com, kubero.dev, github.com, news.ycombinator.com           |
| vercel alternative | encore.dev, catalyst.zoho.com, g2.com, reddit.com, github.com                                |
| background jobs    | medium.com, reddit.com, stackoverflow.com, inngest.com, bullmq.io                            |
| host a website     | hostinger.com, reddit.com, techradar.com, pages.cloudflare.com, docs.github.com, netlify.com |
| cron job           | cronitor.io, linuxize.com, crontab.guru, stackoverflow.com, digitalocean.com                 |

Two source types: community sites (out of scope for now) and vendor pages that answer the question directly. The on-site work:

1. **Answer first.** Every H2 is phrased as the question, followed by a 40 to 60 word paragraph that answers it and can be quoted alone. The homepage FAQ in `src/lib/faq.ts` already does this; apply it to every page type.
2. **One entity sentence, everywhere.** "Ploy is an open-source serverless cloud for apps and AI agents" appears verbatim on the homepage, `/about`, `llms.txt`, every alternatives page and every comparison. Models learn the category from repetition.
3. **List ourselves among others.** Alternatives pages name five to eight real options with honest strengths and when to choose each, Ploy included. Listicles are what AI Overviews cite for "alternatives" and "best" queries; single-vendor pages are not.
4. **Publish citable facts.** Limits, prices, supported frameworks, retry defaults, cold start numbers, in HTML tables with a "last reviewed" date. Competitor numbers carry a source link and date.
5. **Structured data on every page type.** FAQPage on features, use cases, learn and alternatives; ItemList on alternatives; HowTo steps as ordered lists on guides; BreadcrumbList everywhere; `dateModified` that is real.
6. **Machine-readable surface.** Root `llms.txt`, markdown mirrors, server-rendered text that is visible without JavaScript, AI crawlers allowed.
7. **Glossary.** `/learn` pages are the main citation surface for "what is" prompts, which is where Northflank earns most of its mentions.
8. **Freshness.** Re-review comparison, alternatives and pricing pages quarterly and update the visible date.

Prompt set to track monthly (ChatGPT, Google AI Overviews, Perplexity, Claude): "open source Vercel alternative", "best Vercel alternatives", "self-hosted alternative to Vercel", "Heroku alternatives", "Railway alternatives", "where to host a Next.js app with a database", "how to run background jobs in Next.js", "best platform to deploy AI agents", "sandbox for running AI generated code", "serverless SQLite hosting", "how to host a Discord bot for free", "how to host an MCP server", "open source backend as a service", "durable workflow engines", "what is Ploy".

## 8. Rollout

| Wave | Weeks   | Output                                                                                                                                     | Pages |
| ---- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----: |
| 0    | 1       | Technical fixes 1 to 14 above. No new content.                                                                                             |     2 |
| 1    | 2 to 4  | `/alternatives` section with 6 pages, 5 new `/compare` pages, all 14 feature pages upgraded, 3 blog posts retitled, 4 pricing posts        |    15 |
| 2    | 5 to 8  | `/use-cases` with 8 pages, `/deploy` with 4 pages, `/learn` with 10 pages, 8 comparison and pricing posts, 4 new feature pages, 8 subpages |    42 |
| 3    | 9 to 12 | `/templates` gallery (12), `/tools/cron`, 10 more `/learn` pages, 10 adjacent-topic and comparison posts, 11 remaining pages, 6 subpages   |    50 |

Cadence after week 12: four pieces a week (one comparison or alternatives page, one learn page, two guides), plus the quarterly review of every page with competitor facts.

Order inside each wave follows [`content-backlog.md`](./content-backlog.md), which is sorted by ease, then volume, then fit.

## 8a. Ranked plan, 2026-12-25

Sorted by worth: volume and ease of the query, how well Ploy really answers it, and how much an agent gains.

| Rank | Work                                                                                                                          | Why                                                                                                                                          | State   |
| ---: | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
|    1 | Make every public claim true: trial and card, prices, dead buttons, regions, backups, commands                                | A wrong price or a failing command loses the reader and gets repeated by models                                                              | Done    |
|    2 | Agent surface: markdown for every page, a link to it in the head, `llms.txt` that starts with commands, a skill that installs | Every strong competitor has it, and docs pages are what gets cited                                                                           | Done    |
|    3 | `/use-cases/website-with-database`                                                                                            | hosting with database 1,600 (18), how to create a website with a database 70 (3)                                                             | Done    |
|    4 | `/learn/serverless-database`, `/learn/cheap-database-hosting`                                                                 | serverless database 590 (13), cheap database 210 (22), cheap database hosting 50 (35)                                                        | Done    |
|    5 | `/learn/build-a-web-app`, `/use-cases/coding-agents`                                                                          | how to build a web app 880 (7), how to make a website with claude 140 (10)                                                                   | Done    |
|    6 | `/use-cases/mcp-server`                                                                                                       | how to build an mcp server 480 (5), host mcp server 140 (9), typescript mcp server 70 (15)                                                   | Done    |
|    7 | `/deploy/nextjs`, `/deploy/react`                                                                                             | nextjs hosting 210 (37), react hosting 90 (1)                                                                                                | Done    |
|    8 | `/use-cases/backend-hosting`, `/use-cases/ai-agents`, `/use-cases/nextjs-background-jobs`, `/learn/serverless-hosting`        | nodejs hosting 390 (15), backend hosting 140 (12), how to deploy ai agent 90 (11), serverless hosting 50 (22), nextjs background jobs 20 (0) | Done    |
|    9 | A test that crawls both built sites                                                                                           | Titles, canonicals, markdown, and links break silently                                                                                       | Done    |
|   10 | temporal alternatives 210 (0), supabase vs neon 390 (0), vercel queues 210 (17), job scheduler 880 (19)                       | Easy, but each needs its own competitor reading                                                                                              | Waits   |
|   11 | `/deploy/tanstack-start`                                                                                                      | 20, growing. The blog post covers it until a page has more to say                                                                            | Waits   |
|   12 | More `/learn` definitions, `/templates`, `/tools/cron`                                                                        | High volume, weaker fit, many pages. First see whether these twelve get indexed and rank                                                     | Waits   |
|   13 | how to make a website 33,100 (72), static website hosting 880 (65)                                                            | Too hard for a site with 92 referring domains                                                                                                | Not now |

Rule for the new pages: one query group per page. `/features/*` sells a capability, `/use-cases/*` holds the full example, `/deploy/*` answers "where do I host X", `/learn/*` explains and compares, and the blog holds tutorials and news. The section "How to create a website with a database" moved out of the blog post so that it does not compete with the use case page.

Next reading: 2027-01-22 (four weeks after release) and 2027-02-19 (eight weeks). By then a new page that is not in the top 30 for its query gets rewritten or merged.

### Targets

Targets, not forecasts. Benchmarked against dokploy.com and coolify.io.

| Metric                     | Today | Day 30 | Day 90 | Day 180 |
| -------------------------- | ----: | -----: | -----: | ------: |
| Indexed marketing URLs     |    41 |     60 |    150 |     220 |
| Ranking keywords (top 100) |     9 |     60 |    300 |     700 |
| Keywords in top 10         |     0 |      3 |     30 |     100 |
| AI Overview mentions       |     0 |      0 |     20 |     100 |
| ChatGPT mentions           |     0 |      0 |      3 |      15 |

### Measurement

- Weekly: Search Console impressions, clicks and indexed pages by section (URL prefix).
- Monthly: rerun the DataForSEO pulls described in [`README.md`](./README.md) and diff against `data/`; run the prompt set by hand.
- Per page: target keyword position at 2, 4, 8 and 12 weeks. A page not in the top 30 by week 8 gets rewritten or merged, not left.
- Conversions: `feature_page_viewed` and `comparison_viewed` already fire; add the same event to every new page type and attribute signups by landing section.

## 9. Guardrails

- **Accuracy.** Ploy prices and limits come from `apps/ui/src/lib/pricing.ts` and the docs, never from memory. Competitor prices and capabilities are taken from the competitor's own page on the day of writing, linked and dated, and re-verified each quarter.
- **Public content rules.** Never mention the runtime or build dependencies Ploy is built on; the public surface is `ploy.yaml` and the `@meetploy/*` packages. This puts one large keyword off limits (`workerd`, 22,200/mo) on purpose.
- **Capability fit.** Ploy runs TypeScript workers, static sites, and Next.js, Vite and TanStack Start apps. It does not host long-running containers or arbitrary Docker images, so `docker hosting`, `n8n hosting`, `openclaw hosting`, `rails deployment` and gateway-connected Discord bots are not targeted. Discord coverage is limited to bots built on HTTP interactions.
- **Use the existing skills** (`blog`, `changelog`, `knowledge-base`) for format and screenshots, and validate with `turbo run build --filter=ui`.
- **No thin pages.** A template, subpage or glossary entry that cannot carry 400 unique words and one original artifact does not ship.

## 10. Decisions

Recorded 2026-11-18.

1. **Cloudflare as a named competitor: yes.** `vercel vs cloudflare`, `cloudflare workers pricing`, `/compare/cloudflare` and Cloudflare entries on alternatives pages are in scope. The public content rule still applies: Cloudflare is named as a competitor and a migration source, never as something Ploy is built on.
2. **URL taxonomy** in section 5: adopted as written. `/alternatives` shipped in wave 1; `/use-cases`, `/deploy`, `/learn`, `/templates` and `/tools` follow in waves 2 and 3.
3. **Stretch-fit alternatives pages: yes, with an honest angle.** Replit and OpenRouter stay in wave 3. Replit is framed as where to host what was built there; OpenRouter must say plainly that Ploy's model access is bound to a deployment rather than a standalone API.
4. **Static marketing routes: not done as static.** The UI image is built without runtime configuration and reads docs, GitHub and analytics settings from the environment when it starts, so prerendering marketing pages would bake build-time defaults into them. Fix 3 was implemented as cacheable response headers on marketing routes instead (`public, s-maxage=300, stale-while-revalidate=3600` in `next.config.ts`). It only reduces time to first byte once a CDN or shared cache sits in front of the UI; true static rendering needs configuration to move to build time first.

## 10a. Implementation status

| Wave | Status               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Shipped              | Search Console has the `sc-domain:meetploy.com` domain property, with `meetploy.com/sitemap.xml` and `docs.meetploy.com/sitemap.xml` submitted. Bing Webmaster Tools verifies `meetploy.com` through the CNAME `ed5262a2b610431f38de3fc88cee31bf.meetploy.com → verify.bing.com.` in Cloud DNS (project `polar-lights-llc`, zone `meetploy-com`); keep that record, because Bing re-checks it. Both sitemaps are submitted there too. The `GOOGLE_SITE_VERIFICATION` and `BING_SITE_VERIFICATION` meta tag env vars are optional fallbacks and can stay unset. Posts carry a default byline from `BLOG_DEFAULT_AUTHOR` in `apps/ui/src/lib/blog.ts`; change it there or set `author` in a post's frontmatter. |
| 1    | Shipped in code      | Six alternatives pages, five comparisons, four pricing posts, all fourteen feature pages, U1 to U5. The pricing post images are drawn by a script in the house palette rather than rendered by an image model; replace them if a glossier render is wanted.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2    | Part shipped in code | Twelve pages (`/deploy` 2, `/use-cases` 6, `/learn` 4) with three hubs, the agent surface, and the corrections in section 8a. The rest of wave 2 waits for the first readings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 3    | Not started          |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Competitor prices on the new pages were read on 2026-12-25 and are in [`data/competitor-prices.csv`](./data/competitor-prices.csv). Every competitor fact added in waves 0 and 1 was read from the competitor's own pages on 2026-11-18. The review dates live in code (`COMPARISONS_REVIEWED`, `ALTERNATIVES_REVIEWED`, `FEATURES_REVIEWED`, `PRICING_REVIEWED`) and in each pricing post's `updated` field; the next review is due 2027-02-18.

## 11. Later: off-site extension

Not in scope now, recorded because the research surfaced it. The sites that rank and get cited for "alternatives" queries are directories and communities: stackshare.io, saashub.com, devhunt.org, libhunt.com, alternativeto.net, g2.com, Reddit, Hacker News, YouTube, dev.to, awesome-selfhosted. Listings and genuine participation there are the main lever for both links and LLM mentions once the on-site pages exist to point at.
