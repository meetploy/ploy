---
id: "20"
slug: "ci-cd-supply-chain-attacks-build-pipeline"
date: "2026-12-29"
title: "Supply chain attacks on build pipelines: Codecov, CircleCI, tj-actions, Shai-Hulud"
summary: "Five supply chain attacks that stole secrets from CI/CD pipelines, what they had in common, and how to build a pipeline where a poisoned dependency finds nothing worth stealing. Includes how Ploy isolates builds and why enterprises run them in their own network."
categories: ["Security", "Enterprise"]
---

A build pipeline downloads thousands of packages written by strangers, executes their install scripts, and does it in an environment that holds production credentials. Attackers noticed. Over the last five years the build has become the most reliable way into a company that is otherwise well defended.

This post covers five incidents, the pattern they share, and how to set up builds so that the pattern stops working.

## Five incidents

### Codecov, 2021

Attackers modified Codecov's Bash Uploader script, which customers piped into their CI jobs to report test coverage. From January 31 to April 1, 2021, the altered script sent the environment variables of every CI run that used it to a server the attackers controlled. It went unnoticed for two months, until a customer compared the script's checksum with the published one.

### CircleCI, 2023

Malware on a CircleCI engineer's laptop stole a session that had already passed two-factor authentication. The attacker used it to reach production systems and exfiltrate customer environment variables, tokens, and keys in December 2022. In January 2023 CircleCI told every customer to rotate every secret stored on the platform.

### xz Utils, 2024

A contributor using the name "Jia Tan" spent about two years earning maintainer trust in the xz compression library, then shipped a backdoor (CVE-2024-3094) aimed at SSH servers on major Linux distributions. It was caught in March 2024, before reaching stable releases, because an engineer investigated a half-second slowdown in SSH logins.

### tj-actions/changed-files, 2025

In March 2025 a GitHub Action used by more than 23,000 repositories was compromised (CVE-2025-30066). The attacker repointed existing version tags at a malicious commit, so workflows that pinned a version tag ran the new code without any change on their side. The payload dumped CI secrets into build logs, which are public for public repositories.

### Shai-Hulud, 2025

In September 2025 a self-replicating worm spread through npm. It stole credentials from the machines and CI jobs that installed it, then used any npm tokens it found to publish infected versions of other packages owned by the victim. CISA put the count at more than 500 compromised packages. A second wave followed in November.

## What they have in common

In every case the attacker ran code inside a build, or inside the build vendor, and the build environment had more access than the build needed.

- **Secrets were in reach.** Deploy keys, cloud credentials, and registry tokens sat in environment variables that any process in the job could read.
- **The network was open.** The stolen data left over ordinary outbound HTTPS, and nothing stopped it.
- **The reference was mutable.** A URL, a `latest` tag, or a version tag pointed at something different from what was reviewed.
- **Someone else's breach was enough.** Codecov and CircleCI customers did nothing wrong. Their vendor was compromised and their secrets went with it.

You cannot stop every poisoned dependency from reaching a build. You can decide what it finds when it gets there.

## Design the build so there is nothing to steal

1. **Run each build in an isolated sandbox**, not on a shared runner and not inside the service that orchestrates deployments.
2. **Restrict build egress.** A build needs a package registry and a git remote. It does not need the rest of the internet, your internal network, or the cloud metadata endpoint.
3. **Keep platform credentials out of the build.** The job gets the variables the project needs to compile and nothing that can deploy, read other projects, or reach the platform's database.
4. **Use short-lived, read-only source credentials** scoped to one repository.
5. **Pin by digest or commit SHA**, and install from a lockfile.
6. **Separate build from migration.** The process that runs untrusted build scripts should not hold database credentials.

## How Ploy builds

Ploy's builder can run every deployment build in an isolated sandbox, and the design follows the list above:

- **Separate network and egress proxy.** Build sandboxes sit on their own network. Outbound traffic goes through a filtering proxy that denies local and private IP ranges, without the private-service exceptions regular sandboxes have.
- **No platform credentials in the job.** The builder sends project environment variables to the build, never its own. Platform-created job and credential files are removed before a sandbox is archived.
- **Repository-scoped, read-only clone credentials** issued for the build.
- **No fallback.** A failed sandbox build never falls back to executing customer code inside the builder.
- **Resource limits** on memory, CPU, process count, and artifact size.
- **Isolated database migrations.** A separate migrator checks out only `ploy.yaml` and `.sql` files at a commit on the default branch, with no hooks, filters, submodules, or symlinks, applies them, and writes an audit row per migration. The builder then needs no database access at all.
- **A startup check before go-live.** A deployment that cannot start fails in the build log and the previous deployment keeps serving.

The details are in the [self-host guide](https://docs.meetploy.com/self-host).

## For enterprises: put the pipeline inside your perimeter

Isolation limits what a bad dependency can do. It does not change the fact that on any hosted CI or deployment platform, your source code and build secrets are on someone else's systems, next to everyone else's. That is the part Codecov and CircleCI customers could not fix from their side.

Self-hosting Ploy moves the whole pipeline into infrastructure you own:

- The builder, sandboxes, and artifacts run in your accounts and your network.
- Build egress goes only where you allow, for example to your internal package mirror instead of the public registry.
- Source can come from [Ploy Git](https://docs.meetploy.com/platform/ploy-git), a repository hosted by your own Ploy instance, so a push to deploy never leaves your network.
- A compromise of a CI vendor is no longer your incident.

We help enterprise teams set this up, including [restricted and air-gapped installs](/blog/air-gapped-deployment-platform).

## Frequently Asked Questions

### What is a CI/CD supply chain attack?

An attack that reaches you through something your build pipeline trusts: a dependency, a build tool, a CI plugin, or the CI provider itself. The malicious code runs with whatever access the build has.

### Does pinning dependencies prevent these attacks?

It prevents the cases where a tag or URL is repointed, as with tj-actions. It does not help when the version you pinned is itself malicious, which is why limiting secrets and network access in the build matters as much.

### Are self-hosted builds automatically safer?

They remove the vendor as a way in and let you control egress. The builds still run untrusted dependency code, so they should still be sandboxed and kept away from credentials.

## Next steps

- **[Talk to us about Ploy Enterprise](/enterprise)**
- Read [how environment variables leak](/blog/environment-variable-secrets-leak)
- Read [what a vendor breach costs you](/blog/vendor-breach-blast-radius-self-hosting)
