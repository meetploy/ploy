---
id: "19"
slug: "ai-lowered-the-cost-of-hacking"
date: "2026-12-29"
title: "AI lowered the cost of hacking. Your infrastructure boundary has to move."
summary: "Teenagers breached Nvidia, Microsoft, Uber, and MGM before AI could write exploits. Now AI agents run whole intrusion campaigns. What that means for enterprise infrastructure, and why running your deployment platform inside your own accounts shrinks the target."
categories: ["Security", "Enterprise"]
---

For most of the last twenty years, breaking into a large company took skill, time, or money. That assumption is built into how enterprises buy software: a vendor is "secure enough" if attacking it costs more than most attackers can spend.

The cost has collapsed. This post walks through the evidence, what it changes for the systems that build and run your code, and why more enterprises are moving their deployment platform inside their own perimeter.

## Teenagers were already winning before AI

The Lapsus$ group breached Nvidia, Microsoft, Okta, Uber, and Rockstar Games in 2021 and 2022. Its core members were teenagers. One of them, Arion Kurtaj, leaked unreleased Grand Theft Auto VI footage while on police bail, working from a hotel room with a TV streaming stick and a phone. A second member was 17 when convicted.

Scattered Spider followed the same pattern. The September 2023 attack that took down MGM Resorts started with a phone call to the IT help desk. UK police arrested a 17-year-old in connection with it in July 2024, and four people aged 17 to 20 were arrested in July 2025 over the attacks on Marks & Spencer and Co-op.

None of these intrusions used novel exploits. They used phone calls, SIM swaps, bought credentials, MFA prompt spam, and patience. The lesson was already uncomfortable: the weakest point is a person with access, and the attacker does not need to be a professional.

## Then the tools got better

In August 2025, Anthropic reported that a single actor had used an AI coding agent to run a data extortion operation against at least 17 organizations, including healthcare providers and government bodies. The model did the reconnaissance, harvested credentials, chose what to steal, and drafted the ransom notes.

In November 2025, Anthropic disclosed a campaign it attributed to a state-sponsored group, tracked as GTG-1002, that targeted around 30 organizations. By its account the AI carried out 80 to 90 percent of the operation, with humans stepping in at a handful of decision points.

The window between disclosure and exploitation closed at the same time. React2Shell (CVE-2025-55182), an unauthenticated remote code execution flaw in React Server Components rated CVSS 10.0, was disclosed on December 3, 2025. Exploitation in the wild was reported within hours.

Put those together. The skill needed to run a multi-stage intrusion now fits in a prompt, and the time you have to patch is measured in hours, not weeks.

## What this changes for enterprise infrastructure

Three assumptions stop holding.

**"We are not an interesting target."** Automated attackers do not choose targets one at a time. They scan everything and follow whatever answers.

**"Our vendor has a bigger security team than we do."** True, and the vendor is also a much bigger prize. A multi-tenant platform that holds the source code and production secrets of thousands of companies is worth months of attacker effort, because one success pays out thousands of times.

**"We will patch in the next maintenance window."** A patch window is an exposure window. Anything reachable from the public internet needs to be patchable on the day of disclosure, or not reachable.

The practical response is to shrink what an attacker can reach, and to make sure that a breach somewhere else does not become a breach of you.

## The deployment platform is the highest-value system you run

Your deployment platform sees every line of source code, holds every production secret, has write access to production, and runs arbitrary code from your repositories on every push. An attacker who controls it does not need to find a vulnerability in your application. They ship one.

That is why the question "where does this platform run, and who else is on it?" deserves more attention than it usually gets in procurement.

## How Ploy handles it as a service

On hosted Ploy, the defaults are built around containing damage:

- Every deployment runs in its own isolated worker.
- Environment variables marked as secret are encrypted at rest and are not displayed again after creation.
- Builds can run in isolated sandboxes on a separate network behind an egress proxy. The builder sends the project's environment variables to the build job, never its own platform credentials.
- Destructive actions such as deleting resources, resetting databases, and managing members are limited to owners and admins, and enforced on the server.
- [Deployment protection](https://docs.meetploy.com/platform/deployment-protection) puts previews, or the whole project, behind organization sign-in.

That is the right setup for most teams. It still means your code and secrets live on infrastructure you share with other customers and that we operate.

## For enterprises: run it in your own accounts

Ploy is open source, and the self-hosted platform is the same one we run. For an enterprise, that makes a different arrangement possible:

- **Your cloud accounts, your network.** Ploy runs on bare metal, AWS, GCP, Azure, or any container host, behind your firewall, reverse proxy, and DNS.
- **No shared tenancy.** There is no other customer on the system, and no vendor employee account that can be phished into reading your environment variables.
- **A small public surface.** Only the dashboard, the API, and the handler that serves deployments need to accept outside traffic. Everything else stays on a private network. If your apps are internal, none of it needs to face the internet.
- **Restricted or air-gapped installs.** Outbound access can be cut down to what your policy allows. See [running a deployment platform in an air-gapped network](/blog/air-gapped-deployment-platform).
- **Code your security team can read.** They audit the source that runs your workloads, not a summary of it.

We help with the setup. Enterprise customers get an architecture and security review, installation and upgrade support from the engineers who build Ploy, and a pilot on a real workload before anything is signed.

## Frequently Asked Questions

### Are AI-assisted attacks really different from earlier ones?

The techniques are mostly the same: stolen credentials, social engineering, known vulnerabilities. What changed is cost and speed. One person can now run a campaign that used to need a team, and known vulnerabilities get exploited within hours of disclosure.

### Does self-hosting make us secure by itself?

No. It removes shared tenancy and vendor-side compromise from your risk, and it lets you apply your own network controls. You still have to patch, restrict access, and monitor. See [multi-tenant, dedicated, or self-hosted](/blog/multi-tenant-vs-single-tenant-vs-self-hosted) for the trade-offs.

### Can we start on hosted Ploy and move later?

Yes. Every deployment model runs the same open-source platform with the same `ploy.yaml`, so moving a project from our cloud to yours is a migration, not a rewrite.

## Next steps

- **[Talk to us about Ploy Enterprise](/enterprise)** and bring your security team to the first call
- Read [how supply chain attacks reach your build pipeline](/blog/ci-cd-supply-chain-attacks-build-pipeline)
- Or start with the [self-host guide](/blog/self-host-ploy-vercel-alternative)
