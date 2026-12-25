---
id: "18"
slug: "netlify-pricing-explained"
date: "2026-11-18"
updated: "2026-12-25"
title: "Netlify pricing explained: credits, plans, and the free tier"
summary: "Netlify pricing in plain language: Free with 300 credits, Personal at $9, Pro at $20 with unlimited members, and one credit pool that pays for deploys, compute, bandwidth, and requests. Includes credit rates, three worked examples, and what happens when credits run out."
categories: ["Pricing"]
image:
  src: "/blog/netlify-pricing-explained.png"
  alt: "Glowing blue tokens on a dark surface with several dimmed, representing Netlify credits being spent"
  width: 1536
  height: 1024
---

Netlify pricing is built on credits. The **Free** plan is $0 with 300 credits per month, **Personal** is $9 per month with 1,000 credits, **Pro** is $20 per month with unlimited team members and tiers starting at 3,000 credits, and **Enterprise** is custom. Credits are a single pool that pays for production deploys, compute, bandwidth, and web requests.

Every number below was read from Netlify's pricing page and documentation on November 18, 2026. Sources are linked at the end. These credit-based plans apply to accounts created on or after September 4, 2025; older accounts may still be on legacy plans with different rules.

## Netlify pricing plans at a glance

| Plan       | Price                        | Credits per month              | Extra credits |
| ---------- | ---------------------------- | ------------------------------ | ------------- |
| Free       | $0                           | 300, a hard limit              | Not available |
| Personal   | $9/month                     | 1,000                          | $5 per 500    |
| Pro        | $20/month, unlimited members | From 3,000, tiers up to 20,000 | $10 per 1,500 |
| Enterprise | Custom                       | Custom                         | Custom        |

## What does a Netlify credit buy?

| Usage                           | Credits                    |
| ------------------------------- | -------------------------- |
| Production deploy               | 15 each                    |
| Deploy previews, branch deploys | 0                          |
| Compute                         | 10 per GB-hour             |
| Bandwidth                       | 20 per GB                  |
| Web requests                    | 2 per 10,000               |
| AI inference                    | 180 per $1 of model usage  |
| Form submissions                | Free on credit-based plans |

Compute covers serverless, scheduled, and background functions. Web requests include page views, API calls, redirects, and asset requests.

## Is Netlify free?

Yes. The Free plan costs nothing and includes 300 credits per month, deploy previews, a custom domain, and the global CDN. The 300 credits are a hard limit: Free accounts cannot buy more.

Deploys are the part to watch. At 15 credits each, 20 production deploys use the entire monthly allowance before a single visitor arrives. A site that deploys ten times a month has 150 credits left, which is about 7 GB of bandwidth.

## What happens when Netlify credits run out?

Netlify's documentation is direct about it: once the credit balance is used up, all of your web projects are paused and visitors see a "Site not available" page until the balance is restored. On Personal and Pro you can buy credit packs or enable auto recharge, which is off by default. On Free the options are to wait for the next cycle or upgrade.

Monthly credits do not roll over, with one exception: Pro tiers with 5,000 or more monthly credits carry unused credits forward for one additional month. Credits bought in packs do roll over.

## What does Netlify cost in practice?

Three example workloads:

| Workload                                                                         | Credits                             | Plan that fits                     | Monthly total |
| -------------------------------------------------------------------------------- | ----------------------------------- | ---------------------------------- | ------------- |
| Personal blog: 10 deploys, 5 GB bandwidth, 100,000 requests                      | 150 + 100 + 20 = 270                | Free (300)                         | **$0**        |
| Small app: 30 deploys, 20 GB bandwidth, 1M requests, 10 GB-hours of compute      | 450 + 400 + 200 + 100 = 1,150       | Personal (1,000) plus one 500 pack | **$14**       |
| Team product: 100 deploys, 100 GB bandwidth, 5M requests, 50 GB-hours of compute | 1,500 + 2,000 + 1,000 + 500 = 5,000 | Pro (3,000) plus two 1,500 packs   | **$40**       |

A higher Pro tier may cost less than credit packs for the third case; Netlify shows tier prices in the dashboard.

## What surprises people about Netlify pricing?

- **Deploying costs credits.** A team that ships several times a day spends most of a small allowance on deploys alone.
- **Running out pauses every project**, not only the one that used the credits.
- **Free cannot top up.** There is no way to pay for a little more on the Free plan.
- **Auto recharge is off by default**, so a traffic spike can take a paid site offline too unless you turn it on.
- **Pro is not per seat.** The $20 Pro plan includes unlimited members, which makes it cheaper than per-seat platforms for larger teams.
- **Legacy plans differ.** Accounts created before September 4, 2025 may still be on a legacy plan with different metering.

## How Ploy prices the same thing

[Ploy](/) is an open-source serverless cloud for apps and AI agents, and its pricing is deliberately short:

| Plan       | Price                       | What it is                                              |
| ---------- | --------------------------- | ------------------------------------------------------- |
| Self-host  | Free                        | The whole platform on your own servers, no usage limits |
| Free       | $0                          | Where an organization lands after cancelling the trial  |
| Pro        | 7 days free, then $10/month | Unlimited repositories, custom domains, higher limits   |
| Enterprise | Custom                      | Dedicated infrastructure, SLAs                          |

Pro is priced per organization. A new account adds a card at sign-up, and nothing is charged if you cancel before the 7-day trial ends. There is no per-seat charge and no meter on requests or bandwidth. Plans differ by limits, such as CPU time per request, and databases, queues, cron, and durable workflows are included on every plan. The full table is on the [pricing page](/pricing). Ploy runs TypeScript and JavaScript apps, not arbitrary containers, so it is not a like-for-like replacement for every Netlify workload; the [Ploy vs Netlify comparison](/compare/netlify) says where each one fits. For a wider list, see [Netlify alternatives](/alternatives/netlify).

## Frequently Asked Questions

### How much does Netlify cost per month?

Free is $0, Personal is $9, and Pro is $20 per month with unlimited members. Each plan includes monthly credits (300, 1,000, and from 3,000), and extra credits cost $5 per 500 on Personal and $10 per 1,500 on Pro.

### What does the Netlify free tier include?

300 credits per month, which pay for production deploys, compute, bandwidth, and web requests, plus unlimited deploy previews, a custom domain, and the global CDN. It is a hard limit with no option to purchase more.

### How much is Netlify Pro?

$20 per month for the whole team, with unlimited members and a choice of credit tiers from 3,000 to 20,000 credits per month.

### How many credits does a Netlify deploy cost?

A production deploy costs 15 credits. Deploy previews and branch deploys cost 0.

### Is there an alternative to Netlify without usage credits?

Yes. Ploy Pro is a flat $10 per month per organization after a 7-day trial, with no meter on deploys, requests, or bandwidth, and the platform is free to self-host. [Netlify alternatives](/alternatives/netlify) compares six options.

## Sources

All read on November 18, 2026:

- [Netlify pricing](https://www.netlify.com/pricing/)
- [How Netlify credits work](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/how-credits-work/)

## Get started

- **[Try Ploy free](https://meetploy.com/signup)**
- Read [Moving from Netlify to Ploy](/blog/ploy-vs-netlify)
- Next: [Railway pricing explained](/blog/railway-pricing-explained)
