---
id: "16"
slug: "is-vercel-free"
date: "2026-11-18"
updated: "2026-12-25"
title: "Is Vercel free? Hobby plan limits explained"
summary: "Yes, Vercel has a free Hobby plan, but it is limited to personal, non-commercial use and has fixed monthly limits you cannot pay to extend. Here are the Vercel free tier limits, what happens when you hit them, and when you need Pro."
categories: ["Pricing"]
image:
  src: "/blog/is-vercel-free.png"
  alt: "A glowing blue cube inside a larger dashed outline on a dark background, representing the limits of the free Vercel Hobby plan"
  width: 1536
  height: 1024
---

Yes, Vercel is free to use on the **Hobby plan**: $0 per month, with a fixed set of monthly allowances. Two conditions matter more than the numbers. Vercel's terms limit Hobby to "personal or non-commercial use", and a Hobby account cannot buy more usage, so exceeding a limit pauses that feature rather than producing a bill.

The limits below were read from Vercel's documentation on November 18, 2026. Sources are linked at the end.

## What are the Vercel free tier limits?

| Resource                  | Hobby plan                    |
| ------------------------- | ----------------------------- |
| Price                     | $0                            |
| Allowed use               | Personal or non-commercial    |
| Fast Data Transfer        | 100 GB per month              |
| CDN requests              | 1 million per month           |
| Function invocations      | 1 million per month           |
| Active CPU                | 4 hours per month             |
| Provisioned memory        | 360 GB-hours per month        |
| Image transformations     | 5,000 per month               |
| Blob storage              | 1 GB                          |
| Web Analytics events      | 50,000 per month              |
| Projects                  | 200                           |
| Deployments               | 100 per day                   |
| Domains per project       | 50                            |
| Function maximum duration | 300 seconds                   |
| Cron jobs                 | 100 per project, once per day |
| Runtime logs              | 1 hour                        |
| Build machine             | 2 vCPUs, 8 GB of memory       |

For a personal site, a portfolio, or a prototype, those limits are generous.

## Can I use Vercel for free for a commercial project?

No. The Hobby section of Vercel's terms of service says: "You shall only use the Services under a Hobby plan for your personal or non-commercial use." A site that sells something or belongs to a company needs the Pro plan, which starts at $20 per month.

The same section notes that Vercel may change the Hobby plan's features and limits, or stop offering it, at any time.

## What happens when I hit a Hobby limit?

Hobby has no billing cycle and no on-demand usage. Vercel's documentation says that in most cases, if you exceed a usage limit, you have to wait until 30 days have passed before you can use the feature again. Web Analytics is the exception: collection pauses and can resume after 7 days.

The alternative is to upgrade. Pro replaces the fixed allowances with a $20 monthly credit and pay-as-you-go usage after it.

## What does the free plan leave out?

- **Team collaboration.** Hobby is for one person; Pro adds team features and free viewer seats.
- **Frequent cron jobs.** Hobby cron jobs can run at most once per day, with hour-level precision. A schedule that runs more often fails the deployment.
- **Longer log retention.** Runtime logs are kept for 1 hour on Hobby and 1 day on Pro.
- **Skew protection and password protection.** Both are Pro features, and password protection is a paid add-on there.
- **Email support.** It is a Pro feature.
- **A database.** Blob storage is included, but databases come from marketplace partners.

## When do you need Vercel Pro?

You need Pro when the project is commercial, when more than one person deploys, when a limit keeps pausing the site, or when a cron job has to run more than once a day. Pro is a $20 monthly platform fee that includes one seat and $20 of usage credit, plus $20 per additional seat. [Vercel pricing explained](/blog/vercel-pricing-explained) works through what that costs for a team.

## Is there a free option for commercial projects?

Yes, on other platforms. [Ploy](/), an open-source serverless cloud for apps and AI agents, is free to self-host, for commercial projects too. Its managed cloud is not free from the first day: you add a card at sign-up, get 7 days of the Pro plan free, and pay $10 per month per organization after that. If you cancel before the trial ends, nothing is charged and the organization moves to the Free plan, whose terms do not restrict it to non-commercial use. Cron triggers on the Free plan are not limited to once a day, and a SQLite database, queues, and durable workflows are included.

The trade-offs are real: Ploy's Free plan covers up to 3 repositories and allows 1 second of CPU time per HTTP request, and custom domains are part of its $10 per month Pro plan. The [pricing page](/pricing) has every limit, and [Vercel alternatives](/alternatives/vercel) lists seven other options.

## Frequently Asked Questions

### Is Vercel free forever?

The Hobby plan has no time limit today, but it is offered at Vercel's discretion. Its terms say Vercel may change the plan's features and limits or discontinue it at any time.

### How many projects can I have on Vercel's free plan?

Up to 200 projects, with up to 100 deployments per day and 50 domains per project.

### Does the Vercel free tier include serverless functions?

Yes. Hobby includes 1 million function invocations, 4 hours of active CPU, and 360 GB-hours of provisioned memory per month, with a maximum function duration of 300 seconds.

### Can I run cron jobs on Vercel for free?

Yes, with limits. Hobby allows up to 100 cron jobs per project, but each can run at most once per day, and the run can happen at any point within the scheduled hour.

### What is the cheapest paid Vercel plan?

Pro, at a $20 per month platform fee that includes one deploying seat and $20 of usage credit. Each additional deploying seat is $20 per month.

## Sources

All read on November 18, 2026:

- [Vercel Hobby plan](https://vercel.com/docs/plans/hobby)
- [Vercel pricing](https://vercel.com/pricing)
- [Cron jobs usage and pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing)
- [Vercel terms of service](https://vercel.com/legal/terms)

## Get started

- **[Try Ploy free](https://meetploy.com/signup)**
- Read [Vercel pricing explained](/blog/vercel-pricing-explained)
- Next: [Moving from Vercel to Ploy](/blog/ploy-vs-vercel)
