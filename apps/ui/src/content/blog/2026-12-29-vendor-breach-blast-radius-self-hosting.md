---
id: "21"
slug: "vendor-breach-blast-radius-self-hosting"
date: "2026-12-29"
title: "When your vendor gets breached: Okta, Snowflake, Vercel, and the case for owning the boundary"
summary: "Okta in 2023, Snowflake customers in 2024, Vercel in 2026: three incidents where companies were exposed through a platform they relied on. What each one teaches about third-party risk, and how self-hosting your deployment platform takes you out of someone else's blast radius."
categories: ["Security", "Enterprise"]
---

You can run a careful security program and still be breached through a company you pay. Every SaaS platform you rely on holds some of your data, some of your credentials, or a session into your systems, and its employees, contractors, and integrations are part of your attack surface whether or not they appear on your diagram.

Three incidents show how this plays out in practice.

## Okta, 2023: the support system

In October 2023 an attacker used stolen credentials for a service account to get into Okta's customer support system. Customers had uploaded HAR files there for troubleshooting, and some of those files contained live session tokens. The attacker used them to hijack sessions at a handful of customers, several of which were security companies that detected it and told Okta.

Okta first said 134 customers were affected. It later disclosed that the attacker had also downloaded a report with the names and email addresses of all users of its customer support system.

**The lesson:** the breach was not in the product. It was in a side system, the support desk, which held the customer data nobody thought of as sensitive.

## Snowflake customers, 2024: stolen credentials at scale

In 2024 a group tracked as UNC5537 logged in to the Snowflake accounts of about 165 organizations, including Ticketmaster, Santander, and AT&T. Snowflake's own systems were not breached. The attackers used customer credentials harvested by infostealer malware, some of them years old, against accounts that did not have multi-factor authentication.

**The lesson:** a platform reachable from the whole internet with a username and password is only as strong as the weakest credential any of its users ever typed on an infected laptop. A single, public login endpoint also lets one attacker work through hundreds of companies in a row.

## Vercel, 2026: one employee, one third-party AI tool

On April 19, 2026, Vercel disclosed unauthorized access to internal systems. According to its [security bulletin](https://vercel.com/kb/bulletin/vercel-april-2026-security-incident), the incident began with a compromise of Context.ai, a third-party AI tool used by a Vercel employee. The attacker took over that employee's Google Workspace account, then their Vercel account, moved into a Vercel environment, and enumerated and decrypted customer environment variables that had not been marked as sensitive.

Vercel notified a subset of customers and told them to rotate those credentials. It also noted that deleting projects or accounts was not enough, because leaked secrets keep working until they are rotated.

**The lesson:** the chain ran through four organizations: an AI tool, an identity provider, a hosting platform, and finally the customer. The customer had no visibility into the first three links, and no way to defend them.

## The pattern

- **Your vendor's staff are part of your attack surface.** So are the tools they install.
- **Concentration attracts effort.** A platform holding secrets for thousands of companies justifies a level of attacker investment that no single one of those companies would.
- **Your response is limited to rotation.** When the vendor is breached, you find out when they tell you, you learn what they choose to publish, and the only action available is to rotate everything and hope the logs go back far enough.
- **The blast radius is set by the architecture, not by diligence.** A signed security questionnaire does not change what an attacker can read once inside.

None of this makes those vendors careless. It is what multi-tenancy means: shared systems and shared operators mean shared incidents.

## How Ploy limits this as a service

On hosted Ploy, the aim is that a mistake in one place stays small:

- Environment variables marked as secret are encrypted at rest and never displayed after creation.
- Each deployment runs in its own isolated worker. Builds can run in sandboxes that never receive platform credentials.
- Model credentials for the AI gateway are managed per deployment, so your code and your agents never carry provider keys.
- Destructive actions are limited to owners and admins, and enforced on the server.
- The platform is open source, so what we say about it can be checked against the code.

For most teams that is a sound place to run. It is still our cloud, operated by our people.

## For enterprises: take yourself out of the blast radius

The reliable way not to be included in a vendor's incident is not to have your secrets on the vendor's systems.

Self-hosted Ploy runs the whole platform, including the dashboard, API, builder, runtime, databases, queues, workflows, storage, and sandboxes, inside your own cloud accounts or data center:

- **No vendor-side access.** There is no Ploy employee account, support tool, or integration with a path to your code, environment variables, databases, or logs.
- **No public login shared with thousands of other tenants.** The dashboard sits behind your network controls and your access policy.
- **Your logging and retention.** You keep everything as long as your policy requires, in your own systems, and you do not wait for a vendor to tell you what happened.
- **Your network.** It can be restricted to internal access or [air-gapped](/blog/air-gapped-deployment-platform).

If you want isolation without operating the platform, the Dedicated model gives you single-tenant infrastructure that we run. See [multi-tenant, dedicated, or self-hosted](/blog/multi-tenant-vs-single-tenant-vs-self-hosted).

We help enterprise customers with the install: an architecture and security review up front, onboarding from the engineers who build Ploy, and upgrade support afterwards.

## Frequently Asked Questions

### What is third-party or vendor breach risk?

The risk that an attacker reaches your data or systems by compromising a company you rely on, such as a SaaS provider, instead of attacking you directly.

### Does a SOC 2 report or security questionnaire reduce this risk?

It tells you a vendor has controls and that an auditor looked at them. It does not change the architecture. If your secrets are on shared infrastructure, a successful attack on that infrastructure can still reach them.

### What should we do after a vendor discloses a breach?

Rotate every credential the vendor stored or could read, starting with production database and cloud credentials. Review access logs on the systems those credentials unlock, not only the vendor's logs. Then decide whether that data needs to live there at all.

### Is self-hosting more work?

Yes. You take on upgrades, backups, and monitoring. For many enterprises that work is already routine, and the trade is worth it for the systems that hold source code and production secrets.

## Next steps

- **[Talk to us about Ploy Enterprise](/enterprise)**
- Read [how environment variables leak](/blog/environment-variable-secrets-leak)
- Read [AI lowered the cost of hacking](/blog/ai-lowered-the-cost-of-hacking)
