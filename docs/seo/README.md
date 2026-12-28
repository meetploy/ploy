# SEO and GEO research

Internal. Do not publish or quote competitor data from here in public content.

| File                                                                       | What it is                                                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [`seo-geo-plan.md`](./seo-geo-plan.md)                                     | Baseline, competitor analysis, architecture, technical fixes, GEO, rollout                  |
| [`content-backlog.md`](./content-backlog.md)                               | Every page and article to produce, by wave, with keyword data                               |
| [`data/keywords.csv`](./data/keywords.csv)                                 | 1,147 keywords: volume, difficulty, CPC, intent, yearly trend, top-10 links                 |
| [`data/competitor-domains.csv`](./data/competitor-domains.csv)             | 36 domains: ranking keywords, traffic, top-10 counts, LLM mentions                          |
| [`data/competitor-easy-rankings.csv`](./data/competitor-easy-rankings.csv) | Non-brand keywords where 24 competitors rank top 10 at KD 35 or lower, with the ranking URL |
| [`data/serp-snapshots.csv`](./data/serp-snapshots.csv)                     | 38 target queries: who ranks, whether an AI Overview shows, what it cites                   |
| [`data/llm-citations.csv`](./data/llm-citations.csv)                       | Domains ChatGPT and Google AI Overviews cite for 12 topics                                  |

## Method

Pulled on 2026-11-18 through the DataForSEO API. Location United States (`location_code` 2840), language English.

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
