# SEO and GEO research

Internal. Do not publish or quote competitor data from here in public content.

| File                                                                       | What it is                                                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [`seo-geo-plan.md`](./seo-geo-plan.md)                                     | Baseline, competitor analysis, architecture, technical fixes, GEO, rollout                  |
| [`content-backlog.md`](./content-backlog.md)                               | Every page and article to produce, by wave, with keyword data                               |
| [`data/keywords.csv`](./data/keywords.csv)                                 | 1,338 keywords: volume, difficulty, CPC, intent, yearly trend, top-10 links, day pulled     |
| [`data/competitor-domains.csv`](./data/competitor-domains.csv)             | 36 domains: ranking keywords, traffic, top-10 counts, LLM mentions                          |
| [`data/competitor-easy-rankings.csv`](./data/competitor-easy-rankings.csv) | Non-brand keywords where 24 competitors rank top 10 at KD 35 or lower, with the ranking URL |
| [`data/serp-snapshots.csv`](./data/serp-snapshots.csv)                     | 62 result pages with the day pulled: who ranks, AI Overview, what it cites, our position    |
| [`data/llm-citations.csv`](./data/llm-citations.csv)                       | Domains ChatGPT and Google AI Overviews cite for 12 topics                                  |

| [`data/our-rankings.csv`](./data/our-rankings.csv) | What our two hosts rank for, one column per reading |
| [`data/index-check.csv`](./data/index-check.csv) | Every sitemap URL and whether Google showed it in a `site:` query |
| [`data/competitor-prices.csv`](./data/competitor-prices.csv) | Competitor prices behind the public pages, with source link and day read |
| [`data/api-costs.csv`](./data/api-costs.csv) | What each paid data pull cost |

## Where things live

| What                              | Where                                                                                                                                                                                                                                   |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| meetploy.com                      | `apps/ui` (Next.js). Both sites are deployed on Ploy itself                                                                                                                                                                             |
| docs.meetploy.com                 | `apps/docs` (Next.js and Fumadocs), text in `apps/docs/content`                                                                                                                                                                         |
| Titles and descriptions           | meetploy.com: `metadata` in each route, or the data file behind it (`feature-seo.ts`, `comparisons.ts`, `alternatives.ts`, frontmatter in `src/content`). Docs: frontmatter of each page                                                |
| Use cases, deploy and learn pages | `apps/ui/src/content/guides/<section>/<slug>.md`, rendered by `src/components/marketing/guide-page.tsx`. A new file adds the page, its markdown version, the hub, sitemap, `llms.txt`, and footer entry                                 |
| Sitemap and robots                | `apps/ui/src/app/sitemap.ts` and `robots.ts`; `apps/docs/app/sitemap.ts` and `robots.ts`                                                                                                                                                |
| `llms.txt`                        | `apps/ui/src/app/llms.txt/route.ts`; `apps/docs/app/llms.txt/route.ts` and `llms-full.txt/route.ts`                                                                                                                                     |
| Markdown versions                 | Add `.md` to the address. meetploy.com: `src/app/md`, with rewrites in `next.config.ts`. Docs: `app/llms.mdx`, with rewrites in `next.config.mjs`. Each page links to its own in the head                                               |
| Agent skill                       | `apps/docs/skills/ploy/SKILL.md`, served under `/.well-known/agent-skills/`                                                                                                                                                             |
| Prices and limits                 | `apps/ui/src/lib/pricing.ts`, limits enforced from `packages/shared/src/plan.ts`                                                                                                                                                        |
| The checks that guard all of it   | `apps/ui/src/public-sites.spec.ts` starts both built sites and crawls them without JavaScript. `apps/docs/platform-build.e2e.ts` builds the docs as a deployment does: there, route handlers run on every request and cannot read files |

## Method

First pulled on 2026-11-18, extended on 2026-12-25, through the DataForSEO API. Location United States (`location_code` 2840), language English.

| Question                            | Endpoint                                                      |
| ----------------------------------- | ------------------------------------------------------------- |
| How big is each domain              | `/v3/dataforseo_labs/google/domain_rank_overview/live`        |
| What a domain ranks for             | `/v3/dataforseo_labs/google/ranked_keywords/live`             |
| Keyword expansion from a seed       | `/v3/dataforseo_labs/google/keyword_suggestions/live`         |
| Metrics for a hand-picked list      | `/v3/dataforseo_labs/google/keyword_overview/live`            |
| Who ranks, and AI Overview sources  | `/v3/serp/google/organic/live/advanced`                       |
| LLM mention counts per domain       | `/v3/ai_optimization/llm_mentions/multi_target_metrics/live`  |
| Which domains LLMs cite for a topic | `/v3/ai_optimization/llm_mentions/top_mentioned_domains/live` |

Filters used for competitor rankings: position 10 or better, keyword difficulty 35 or lower, volume 90 or higher, brand name excluded.

## Reading the data

- Volume is a 12-month average of Google US searches. Close variants often share one number; do not add them unless the backlog says "combined".
- Keyword difficulty is missing (`n/a`) for many comparison queries. Use `avg_referring_domains_top10` instead: under 15 means the current results have almost no links.
- Traffic figures are modelled estimates, useful for comparing domains, not as absolute numbers.
- In `serp-snapshots.csv`, organic domains are read from result breadcrumbs. Forum and video results without a parseable domain are omitted.
- LLM mention counts cover ChatGPT and Google AI Overviews only.

## Refreshing

Monthly: rerun `domain_rank_overview` and `ranked_keywords` for `meetploy.com`, and `multi_target_metrics` for `meetploy.com` plus the peer group, and record the numbers in section 8 of the plan. Quarterly: rerun `keyword_overview` for the primary keywords in the backlog and re-verify every competitor price and capability quoted on the site.
