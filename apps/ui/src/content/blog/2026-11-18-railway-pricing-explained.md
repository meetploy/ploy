---
id: "17"
slug: "railway-pricing-explained"
date: "2026-11-18"
updated: "2026-12-25"
title: "Railway pricing explained: plans, rates, and real costs"
summary: "Railway pricing in plain language: a Free plan with $5 of monthly credit, Hobby at $5 and Pro at $20 of minimum usage, then per-second billing for CPU, memory, storage, and egress. Includes three worked examples and the Railway free tier limits."
categories: ["Pricing"]
image:
  src: "/blog/railway-pricing-explained.png"
  alt: "Glowing blue container shapes on a track receding into the dark, representing Railway usage-based pricing"
  width: 1536
  height: 1024
---

Railway pricing is a subscription plus usage. The **Free** plan is $0 with $5 of credit per month, **Hobby** is $5 per month and **Pro** is $20 per month, each including that amount in usage credits, and **Enterprise** is custom. Above the included credit you pay for the CPU, memory, storage, and network egress your services use, measured per second.

Every number below was read from Railway's pricing page and documentation, most recently on December 25, 2026. Sources are linked at the end.

## Railway pricing plans at a glance

| Plan       | Price             | Included usage     | Per-service limit      | Log history |
| ---------- | ----------------- | ------------------ | ---------------------- | ----------- |
| Free       | $0                | $5 of credit/month | 1 vCPU, 0.5 GB RAM     | 3 days      |
| Hobby      | $5/month minimum  | $5 of credits      | 48 vCPU, 48 GB RAM     | 7 days      |
| Pro        | $20/month minimum | $20 of credits     | 1,000 vCPU, 1 TB RAM   | 30 days     |
| Enterprise | Custom            | Custom             | 2,400 vCPU, 2.4 TB RAM | 90 days     |

Hobby is a single-developer workspace; Pro includes unlimited workspace seats.

The subscription fee goes toward usage: on Hobby, a month with $3 of usage costs $5, and a month with $12 of usage costs $12.

## What are Railway's usage rates?

| Resource       | Price                            |
| -------------- | -------------------------------- |
| Memory         | $10 per GB per month             |
| CPU            | $20 per vCPU per month           |
| Volume storage | $0.15 per GB per month           |
| Network egress | $0.05 per GB                     |
| Object storage | $0.015 per GB-month, egress free |
| Builds         | Free                             |

Rates are charged per second for what a service actually uses, so a container that averages a quarter of a vCPU pays for a quarter of a vCPU. Sandboxes and other virtual machine workloads have their own, higher rates.

## Is Railway free?

There is a Free plan, and it is small. New accounts start with a 30-day trial that includes a one-time $5 grant. After 30 days, or once the $5 is spent, the account moves to the Free plan: $5 of usage credit per month, no credit card, and services that sleep when idle and wake on request.

| Limit                | Free plan after the trial |
| -------------------- | ------------------------- |
| Monthly credit       | $5                        |
| Projects             | 1                         |
| Services per project | 3                         |
| CPU per service      | Up to 1 vCPU              |
| RAM per service      | Up to 0.5 GB              |
| Volume storage       | 0.5 GB                    |
| Custom domains       | 0                         |
| Cron jobs            | Trial only                |
| Log retention        | 3 days                    |

At the published rates, $5 covers a service holding 0.5 GB of memory for a whole month, before any CPU. Services on the Free plan sleep while idle, so it suits small apps with occasional traffic, and Hobby is the entry point for anything that has to stay awake.

## What does Railway cost in practice?

Three example workloads, assuming services run all month at the stated average usage:

| Workload                                                                       | Usage                                                     | Plan  | Monthly total |
| ------------------------------------------------------------------------------ | --------------------------------------------------------- | ----- | ------------- |
| Small API: 0.25 vCPU, 0.5 GB RAM, 10 GB egress                                 | $5.00 CPU + $5.00 memory + $0.50 egress                   | Hobby | **$10.50**    |
| Web app plus Postgres: 1 vCPU and 2 GB RAM in total, 5 GB volume, 50 GB egress | $20.00 CPU + $20.00 memory + $0.75 volume + $2.50 egress  | Hobby | **$43.25**    |
| Team production: 4 vCPU, 8 GB RAM, 50 GB volume, 200 GB egress                 | $80.00 CPU + $80.00 memory + $7.50 volume + $10.00 egress | Pro   | **$177.50**   |

In each case usage exceeds the plan's included credit, so the bill equals the usage. Memory and CPU dominate; egress and storage are small.

## What surprises people about Railway pricing?

- **Idle services still cost money.** A container is billed for the memory it holds whether or not it is serving requests, unless you enable the serverless option that sleeps idle services.
- **Free services sleep.** The $5 of monthly credit goes further because idle services stop, and the next visitor waits while one wakes.
- **The plan fee is a minimum, not a flat price.** Hobby is $5 only while usage stays under $5.
- **Databases are services too.** A Postgres instance is billed for its own memory, CPU, and volume like any other container.
- **Limits scale with the plan.** Hobby allows 2 custom domains and 7 days of logs; Pro allows 20 and 30 days.
- **Seats are not the cost driver.** Pro includes unlimited workspace seats.

## How Ploy prices the same thing

[Ploy](/) is an open-source serverless cloud for apps and AI agents, and its pricing is deliberately short:

| Plan       | Price                       | What it is                                              |
| ---------- | --------------------------- | ------------------------------------------------------- |
| Self-host  | Free                        | The whole platform on your own servers, no usage limits |
| Free       | $0                          | Where an organization lands after cancelling the trial  |
| Pro        | 7 days free, then $10/month | Unlimited repositories, custom domains, higher limits   |
| Enterprise | Custom                      | Dedicated infrastructure, SLAs                          |

Pro is priced per organization. A new account adds a card at sign-up, and nothing is charged if you cancel before the 7-day trial ends. There is no per-seat charge and no meter on requests or bandwidth. Plans differ by limits, such as CPU time per request, and databases, queues, cron, and durable workflows are included on every plan. The full table is on the [pricing page](/pricing). Ploy runs TypeScript and JavaScript apps, not arbitrary containers, so it is not a like-for-like replacement for every Railway workload; the [Ploy vs Railway comparison](/compare/railway) says where each one fits. For a wider list, see [Railway alternatives](/alternatives/railway).

## Frequently Asked Questions

### How much does Railway cost per month?

At least $5 on Hobby or $20 on Pro, plus any usage above the included credit. In the examples above, a small always-on API comes to about $10 per month and a web app with a Postgres database to about $43, at the published rates of $20 per vCPU and $10 per GB of memory per month.

### What is the Railway Hobby plan?

Hobby is Railway's plan for individual developers: $5 per month of minimum usage with $5 of credits included, up to 48 vCPU and 48 GB of RAM per service, up to 5 GB of volume storage, 2 custom domains, and 7-day log history.

### Does Railway have a free tier?

Yes, a limited one. After a 30-day trial with $5 of credit, the Free plan provides $5 of credit per month, one project, and services capped at 1 vCPU and 0.5 GB of RAM.

### Does Railway charge per seat?

No. Hobby is a single-developer workspace, and Pro includes unlimited workspace seats in its $20 minimum.

### Is there a cheaper alternative to Railway?

For apps with uneven traffic, a serverless platform costs less because nothing runs between requests. Ploy Pro is a flat $10 per month per organization for TypeScript and JavaScript apps. For always-on containers, a self-hosted platform on a rented server is usually the cheapest route. [Railway alternatives](/alternatives/railway) compares seven options.

## Sources

The pricing page and plan reference were read on December 25, 2026, the trial page on November 18, 2026:

- [Railway pricing](https://railway.com/pricing)
- [Railway pricing plans](https://docs.railway.com/reference/pricing/plans)
- [Railway free trial](https://docs.railway.com/reference/pricing/free-trial)

## Get started

- **[Try Ploy free](https://meetploy.com/signup)**
- See the [Ploy vs Railway comparison](/compare/railway)
- Next: [Vercel pricing explained](/blog/vercel-pricing-explained)
