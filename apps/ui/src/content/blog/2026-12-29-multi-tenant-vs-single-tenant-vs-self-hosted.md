---
id: "24"
slug: "multi-tenant-vs-single-tenant-vs-self-hosted"
date: "2026-12-29"
title: "Multi-tenant, dedicated, or self-hosted: choosing where your deployment platform runs"
summary: "A security comparison of the three ways to run a deployment platform: shared multi-tenant cloud, dedicated single-tenant infrastructure, and self-hosted in your own accounts. Who can reach your code and secrets in each, what each protects against, and how to choose."
categories: ["Security", "Enterprise", "Comparisons"]
---

"Is it secure?" is the wrong first question to ask about a deployment platform. The useful questions are narrower: who else runs code on the same machines, who operates them, and what does an attacker reach after compromising the vendor?

The answers depend on the deployment model far more than on any feature. This post compares the three models, using Ploy as the example because it offers all three on the same open-source platform.

## The three models

| Model             | Runs on             | Operated by | Tenancy                | Vendor staff can reach your data |
| ----------------- | ------------------- | ----------- | ---------------------- | -------------------------------- |
| **Managed cloud** | Vendor's cloud      | Vendor      | Shared with others     | Yes, as operators                |
| **Dedicated**     | Vendor's cloud      | Vendor      | Your organization only | Yes, as operators                |
| **Self-hosted**   | Your infrastructure | Your team   | Yours                  | No                               |

## Managed cloud: shared and fast

You sign up, connect a repository, and deploy in minutes. The vendor patches, scales, and monitors. Isolation between customers is done in software: on Ploy, every deployment runs in its own isolated worker, and builds can run in separate sandboxes.

**What it protects against:** your own operational mistakes. You are unlikely to patch faster or monitor better than a team that does only that.

**What it leaves open:**

- A flaw in tenant isolation exposes you to other customers.
- A compromise of the vendor, including one that starts with [a single employee account](/blog/vendor-breach-blast-radius-self-hosting), can reach your secrets.
- The login page is public, so stolen credentials work from anywhere.
- Retention, region, and logging follow the vendor's policy.

**Choose it when** speed matters most and the data involved would not end your quarter if it leaked.

## Dedicated: your own infrastructure, someone else's hands

Dedicated gives you single-tenant infrastructure reserved for your organization and still operated by the vendor. On Ploy that comes with a service-level agreement, volume pricing, and data retention set to your policy.

**What it protects against:** everything in the shared-tenancy category. No other customer's code runs next to yours, so a tenant-isolation bug or a noisy neighbor is not your problem.

**What it leaves open:** the vendor still operates the system, so a compromise of the vendor's staff or tooling is still a path to your environment.

**Choose it when** you need isolation and contractual guarantees but do not want to run the platform.

## Self-hosted: your accounts, your network, your keys

Self-hosted Ploy runs the whole platform in your environment: dashboard, API, builder, runtime, databases, queues, workflows, storage, and sandboxes, on bare metal, AWS, GCP, Azure, or any container host.

**What it protects against:**

- **Vendor compromise.** There is no vendor-operated system holding your code or secrets.
- **Shared tenancy.** You are the only tenant.
- **Internet exposure.** The platform can sit behind your firewall, reachable only from your network, or be [restricted or air-gapped](/blog/air-gapped-deployment-platform).
- **Policy mismatch.** Region, retention, encryption keys, and access reviews are yours. Retention is unlimited if you want it to be.

**What it leaves open:** the work is yours. Upgrades, backups, monitoring, and incident response need an owner. A self-hosted platform that nobody patches is worse than a managed one.

**Choose it when** the platform will hold source code and production credentials for regulated or business-critical systems, or when procurement rules out a managed vendor.

## What does not change between models

The usual objection to self-hosting is that you get a second-class product. On Ploy all three models run the same open-source code:

- The same `ploy.yaml`, CLI, and local emulator.
- The same push-to-deploy flow, preview URLs, and rollbacks.
- The same databases, queues, workflows, cron, sandboxes, auth, and AI gateway.

Moving a project from our cloud to yours is a migration, not a rewrite. Many teams start on the managed cloud, prove the workflow, and move the sensitive workloads in-house later.

## A threat-by-threat view

| Threat                                                                             | Managed cloud      | Dedicated        | Self-hosted                       |
| ---------------------------------------------------------------------------------- | ------------------ | ---------------- | --------------------------------- |
| Another tenant escapes isolation                                                   | Software isolation | Not applicable   | Not applicable                    |
| Vendor employee account is compromised                                             | Exposed            | Exposed          | Not applicable                    |
| Stolen dashboard credentials used from outside                                     | Possible           | Possible         | Blocked by your network           |
| [Malicious dependency in a build](/blog/ci-cd-supply-chain-attacks-build-pipeline) | Sandboxed          | Sandboxed        | Sandboxed, with your egress rules |
| Unpatched platform vulnerability                                                   | Vendor patches     | Vendor patches   | You patch                         |
| Data kept longer or shorter than policy allows                                     | Vendor policy      | Custom retention | Your policy                       |

No column is free of risk. The difference is whether each risk sits with you, where you can act on it, or with a third party, where you can only ask.

## Why the balance is shifting toward self-hosting

Two things changed. Attacks got cheaper: [AI now does most of the work](/blog/ai-lowered-the-cost-of-hacking) of an intrusion, and large shared platforms are the most rewarding targets to point it at. And self-hosting got easier: a platform that used to take a team to assemble now ships as container images with a Compose file.

For enterprises, there is also help. Ploy Enterprise includes an architecture and security review, installation and upgrade support from our engineers, onboarding on a real workload, an SLA, a DPA, and 24/7 premium support. You own the boundary without figuring it out alone.

## Frequently Asked Questions

### What is the difference between single-tenant and self-hosted?

Single-tenant, or dedicated, means the infrastructure serves only your organization but the vendor still runs it. Self-hosted means it runs in your own accounts and your team operates it.

### Is self-hosted software more secure than SaaS?

It removes vendor compromise and shared tenancy from your risk and lets you apply your own network controls. It adds the responsibility to patch and monitor. For systems that hold source code and production secrets, most enterprise security teams prefer that trade.

### Can we mix models?

Yes. Because every model runs the same platform, you can keep public marketing sites on the managed cloud and run regulated workloads on a self-hosted instance, with the same configuration and tooling.

### How much does self-hosted Ploy cost?

The open-source platform is free to run. Enterprise pricing covers support, onboarding, SLAs, and the commercially licensed features, and is quoted per engagement.

## Next steps

- **[Talk to us about Ploy Enterprise](/enterprise)**
- Read the [self-host guide](/blog/self-host-ploy-vercel-alternative)
- Read [running a deployment platform in an air-gapped network](/blog/air-gapped-deployment-platform)
