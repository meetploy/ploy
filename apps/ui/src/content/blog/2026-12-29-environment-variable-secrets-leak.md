---
id: "23"
slug: "environment-variable-secrets-leak"
date: "2026-12-29"
title: "How environment variables leak, and how to limit the damage"
summary: "Environment variables are where production secrets live and where attackers look first. Six ways they leak, from build scripts and logs to preview deployments and platform breaches, with the controls that stop each one and how Ploy and self-hosted Ploy handle secrets."
categories: ["Security", "Enterprise"]
---

Ask an attacker what they want from your infrastructure and the answer is rarely the server. It is the list of environment variables: the database URL, the cloud access key, the payment provider secret, the signing key. With those they do not need to stay in your systems. They log in to everything else as you.

Environment variables are convenient for the same reason they are dangerous. Every process can read them, they get copied into every environment, and they are stored together in one place. This post goes through the ways they leak and what to do about each.

## Six ways secrets get out

### 1. A dependency reads them during the build

Any install script or build plugin runs with the build's full environment. The Codecov uploader compromise in 2021 and the Shai-Hulud npm worm in 2025 both worked by reading environment variables in CI jobs and sending them out.

**Control:** give the build only the variables it needs to compile, run it in an isolated sandbox, and restrict where it can connect.

### 2. They are printed to logs

The 2025 compromise of the `tj-actions/changed-files` GitHub Action dumped CI secrets straight into build logs. Less dramatically, a debug statement that prints the environment, or an error handler that logs a full request with its `Authorization` header, does the same thing every day.

**Control:** treat logs as sensitive data, restrict who can read them, and keep them in a system you control.

### 3. They are bundled into the client

Frameworks expose variables with a public prefix, such as `NEXT_PUBLIC_` or `VITE_`, to the browser. A secret given the wrong prefix, or imported into a client component, ships to every visitor in a JavaScript file.

**Control:** review what carries a public prefix, and keep server secrets in server-only code.

### 4. A preview deployment exposes them

Preview deployments run unreviewed code from a branch, often with production secrets, at a URL anyone with the link can open. A debug route on a preview is a public endpoint.

**Control:** put previews behind sign-in, and use separate, lower-privilege credentials for non-production environments.

### 5. The platform that stores them is breached

In January 2023 CircleCI told all customers to rotate every secret after an attacker, working from a stolen employee session, exfiltrated customer environment variables and keys. In April 2026 Vercel disclosed that an attacker who compromised an employee account had enumerated and decrypted customer environment variables that were not marked as sensitive.

**Control:** this one cannot be fixed from the customer side. It depends on where the secrets are stored and who operates that system.

### 6. Your running application is exploited

A remote code execution bug gives the attacker the process, and the process has the environment. React2Shell (CVE-2025-55182) in December 2025 was exploited within hours of disclosure, and reading environment variables was among the first things attackers did with it.

**Control:** patch fast, scope each credential to the least it needs, and restrict outbound connections so stolen values are harder to send out.

## Reduce what a leaked secret is worth

Prevention fails eventually, so plan for the leak:

- **Scope every credential.** A database user for one service, not an admin. A cloud role limited to one bucket.
- **Separate environments.** Production secrets never appear in preview or development.
- **Prefer short-lived credentials** over static keys wherever the provider supports them.
- **Do not hand out provider keys at all** when a proxy can hold them.
- **Be able to rotate in an hour.** Know where each secret is used and who owns it. A rotation you have never practiced takes days.
- **Restrict by network.** A database password is worth much less when the database only accepts connections from inside your network.

That last point is the strongest. A leaked credential for a system that is unreachable from the internet is an incident report, not a breach.

## How Ploy handles secrets

- **Encrypted at rest.** Environment variables set as [secret](https://docs.meetploy.com/platform/env-vars) are encrypted and never displayed again after creation.
- **Builds do not get platform credentials.** The builder passes the project's variables to the build job and nothing of its own. Sandboxed builds run on a separate network behind an egress proxy.
- **Short-lived files instead of launch environment.** In hosted sandboxes, per-command environment variables and git tokens go through short-lived files, not the sandbox's launch environment.
- **No model provider keys in your code.** The AI gateway manages model credentials per deployment, so workers and agents never carry provider keys. Sandbox AI tokens are valid for one hour and refreshed while the sandbox runs.
- **Private previews.** New projects start with [deployment protection](https://docs.meetploy.com/platform/deployment-protection) on previews: branch and commit URLs open only for signed-in members of your organization.
- **Server-enforced roles.** Only owners and admins can change protection settings, delete resources, or manage members.

## For enterprises: keep the secret store in your own account

Leak number five is the one the controls above cannot remove. On any hosted platform, your secrets are in a database you do not operate, protected by an encryption key you do not hold, reachable by staff you have not vetted.

Self-hosted Ploy changes all three:

- **Your database and your encryption key.** Secrets are encrypted with a key that exists only in your environment.
- **Your access list.** The only people who can reach the platform's internals are your own operators, under your own access policy.
- **Your network.** Run the platform on a private or [restricted network](/blog/air-gapped-deployment-platform) so that a credential stolen from an application still cannot be used from outside.
- **Your audit trail.** Logs stay in your systems, with the retention your policy requires.

We help enterprise teams install and run it, starting with an architecture and security review.

## Frequently Asked Questions

### Are environment variables a safe place for secrets?

They are an acceptable place if they are encrypted at rest, scoped tightly, kept out of builds and logs that do not need them, and stored on a system you trust. The risk comes from how widely they are readable and where they are stored.

### What should we rotate first after a suspected leak?

Credentials that grant the broadest access and work from anywhere: cloud provider keys, production database credentials, signing keys, and tokens for source control and package registries.

### Does marking a variable as secret make it safe from a platform breach?

It raises the bar, because the value is stored encrypted and is not readable through the dashboard. Whether it holds against an attacker inside the platform depends on where the decryption key lives. When you self-host, it lives with you.

## Next steps

- **[Talk to us about Ploy Enterprise](/enterprise)**
- Read [when your vendor gets breached](/blog/vendor-breach-blast-radius-self-hosting)
- Read [supply chain attacks on build pipelines](/blog/ci-cd-supply-chain-attacks-build-pipeline)
