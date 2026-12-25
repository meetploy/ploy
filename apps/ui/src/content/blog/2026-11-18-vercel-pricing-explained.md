---
id: "15"
slug: "vercel-pricing-explained"
date: "2026-11-18"
updated: "2026-12-25"
title: "Vercel pricing explained: Hobby, Pro, and usage costs"
summary: "Vercel pricing in plain language: Hobby is $0 for non-commercial use, Pro is a $20 monthly platform fee plus $20 per extra seat plus metered usage, and Enterprise is custom. Includes the usage rates, three worked examples, and the common surprises."
categories: ["Pricing"]
image:
  src: "/blog/vercel-pricing-explained.png"
  alt: "Glowing blue wireframe bars rising in height on a dark background, representing Vercel pricing as usage grows"
  width: 1536
  height: 1024
---

Vercel pricing has three plans: **Hobby** at $0 for personal, non-commercial projects, **Pro** at a $20 per month platform fee that includes one seat and $20 of usage credit, and **Enterprise** at a custom price. On Pro, each additional developer seat is $20 per month and usage beyond the credit is billed per resource. The rest of this post is what those sentences mean for an actual bill.

Every number below was read from Vercel's own pricing and documentation pages on November 18, 2026, and is linked at the end. Vercel publishes usage rates as "starting at" prices that vary by region, so treat the examples as estimates and check the source before you budget.

## Vercel pricing plans at a glance

| Plan       | Price                  | Seats                                 | Usage                                        |
| ---------- | ---------------------- | ------------------------------------- | -------------------------------------------- |
| Hobby      | $0                     | 1                                     | Fixed monthly allowances, no way to buy more |
| Pro        | $20/month platform fee | 1 included, $20/month each after that | $20 monthly credit, then pay as you go       |
| Enterprise | Custom                 | Custom                                | Custom                                       |

Viewer seats on Pro, read-only access to the dashboard, are free and unlimited.

## What does the Hobby plan include?

Hobby is free, and Vercel's terms restrict it to "personal or non-commercial use". The monthly allowances:

| Resource                  | Hobby allowance      |
| ------------------------- | -------------------- |
| Fast Data Transfer        | 100 GB               |
| CDN requests              | 1 million            |
| Function invocations      | 1 million            |
| Active CPU                | 4 hours              |
| Provisioned memory        | 360 GB-hours         |
| Image transformations     | 5,000                |
| Web Analytics events      | 50,000               |
| Projects                  | 200                  |
| Deployments per day       | 100                  |
| Function maximum duration | 300 seconds          |
| Cron jobs                 | At most once per day |
| Runtime logs              | 1 hour               |

Hobby accounts cannot purchase additional usage. In most cases, when a limit is exceeded you wait until 30 days have passed before the feature works again. There is a separate post on [whether Vercel is really free](/blog/is-vercel-free).

## How does Vercel Pro pricing work?

Pro has three parts:

1. **Platform fee: $20 per month.** It includes one deploying seat and $20 of usage credit. The lowest Flat Rate CDN tier is also included, with a capacity of 1 million CDN requests and 1 TB of data transfer per month.
2. **Seats: $20 per month for each additional developer.** A team of five pays $20 plus four more seats, $100 per month, before usage.
3. **Usage.** The $20 credit applies to every metered resource from the first unit. Once it is spent, usage is billed on demand. Unused credit expires at the end of the month.

The main usage rates on Pro:

| Resource                         | Starting rate          |
| -------------------------------- | ---------------------- |
| Fluid Active CPU                 | $0.128 per hour        |
| Fluid Provisioned Memory         | $0.0106 per GB-hour    |
| Function invocations             | $0.60 per million      |
| ISR reads / writes               | $0.40 / $4 per million |
| Image transformations            | $0.05 per 1,000        |
| Blob storage                     | $0.023 per GB          |
| Build minutes, standard machines | $0.014 per minute      |
| Web Analytics events             | $3 per 100,000         |
| Workflow events                  | $20 per million        |

Add-ons are priced separately: SAML single sign-on is $300 per month, a HIPAA BAA is $350 per month, password protection is $20 per project per month, and static IPs are $100 per project per month.

## What does Vercel cost in practice?

Three example workloads, using the starting rates above:

| Workload                                                                              | Seats and platform | Usage                                                       | Monthly total |
| ------------------------------------------------------------------------------------- | ------------------ | ----------------------------------------------------------- | ------------- |
| Solo developer, small app, usage inside the credit                                    | $20                | Covered by the $20 credit                                   | **$20**       |
| Team of five, moderate traffic, usage inside the credit                               | $20 + 4 × $20      | Covered by the $20 credit                                   | **$100**      |
| Team of five, API-heavy app: 100 CPU hours, 2,000 GB-hours of memory, 20M invocations | $20 + 4 × $20      | $12.80 + $21.20 + $12.00 = $46.00, less $20 credit = $26.00 | **$126**      |

The pattern: for small teams the seat count, not the traffic, is most of the bill. Usage becomes the larger part only for compute-heavy or high-traffic apps.

## What surprises people about Vercel pricing?

- **Hobby is not for commercial projects.** A product that earns money needs Pro from the first day.
- **Pro is per seat.** Everyone who deploys needs a $20 seat; only viewers are free.
- **On-demand usage is uncapped by default.** New Pro teams get a spend notification at $200 per billing cycle, and you can configure a hard limit that pauses projects, but you have to set it.
- **Hobby cron jobs run at most once a day.** An expression that runs more often fails the deployment.
- **Exceeding a Hobby limit means waiting**, usually 30 days, because Hobby cannot buy more usage.
- **Databases are not part of the plan.** They come from marketplace partners with their own pricing.

## How Ploy prices the same thing

[Ploy](/) is an open-source serverless cloud for apps and AI agents, and its pricing is deliberately short:

| Plan       | Price                       | What it is                                              |
| ---------- | --------------------------- | ------------------------------------------------------- |
| Self-host  | Free                        | The whole platform on your own servers, no usage limits |
| Free       | $0                          | Where an organization lands after cancelling the trial  |
| Pro        | 7 days free, then $10/month | Unlimited repositories, custom domains, higher limits   |
| Enterprise | Custom                      | Dedicated infrastructure, SLAs                          |

Pro is priced per organization. A new account adds a card at sign-up, and nothing is charged if you cancel before the 7-day trial ends. There is no per-seat charge and no meter on requests or bandwidth. Plans differ by limits, such as CPU time per request, and databases, queues, cron, and durable workflows are included on every plan. The full table is on the [pricing page](/pricing). Ploy runs TypeScript and JavaScript apps, not arbitrary containers, so it is not a like-for-like replacement for every Vercel workload; the [Ploy vs Vercel comparison](/compare/vercel) says where each one fits. If you are comparing options more widely, the [Vercel alternatives](/alternatives/vercel) page covers eight of them.

## Frequently Asked Questions

### How much does Vercel cost per month?

Hobby is $0. Pro starts at $20 per month for one developer, including $20 of usage credit, and each additional developer seat is $20 per month. A five-person team therefore starts at $100 per month before usage beyond the credit. Enterprise pricing is custom.

### Is Vercel Pro priced per user?

Partly. The $20 platform fee includes one deploying seat, and every additional seat that can deploy costs $20 per month. Viewer seats are free and unlimited.

### What happens if I exceed the Hobby limits?

Hobby accounts cannot buy additional usage. In most cases you have to wait until 30 days have passed before you can use the affected feature again, or upgrade to Pro.

### Does Vercel charge for bandwidth?

Hobby includes 100 GB of Fast Data Transfer per month. Pro includes the lowest Flat Rate CDN tier, with 1 TB of data transfer and 1 million CDN requests per month, instead of billing each gigabyte directly.

### Is there a cheaper alternative to Vercel?

It depends on the workload. Platforms with flat or per-organization pricing cost less for teams, because they do not charge per seat: Ploy Pro is $10 per month for the whole organization, and Ploy is free to self-host. See [Vercel alternatives](/alternatives/vercel) for a fuller list.

## Sources

All read on November 18, 2026:

- [Vercel pricing](https://vercel.com/pricing)
- [Vercel Hobby plan](https://vercel.com/docs/plans/hobby)
- [Vercel Pro plan](https://vercel.com/docs/plans/pro-plan)
- [Cron jobs usage and pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing)
- [Vercel terms of service](https://vercel.com/legal/terms)

## Get started

- **[Try Ploy free](https://meetploy.com/signup)**
- Read [Moving from Vercel to Ploy](/blog/ploy-vs-vercel)
- Next: [Is Vercel free?](/blog/is-vercel-free)
