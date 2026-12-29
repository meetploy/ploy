---
id: "22"
slug: "air-gapped-deployment-platform"
date: "2026-12-29"
title: "Running a deployment platform in an air-gapped or restricted network"
summary: "What air-gapped and restricted-network deployment actually requires: which connections a deployment platform makes, how to replace or remove each one, and how enterprises run self-hosted Ploy inside their own perimeter with our help."
categories: ["Security", "Enterprise", "Guides"]
---

Most deployment platforms assume the internet. They pull images from public registries, install packages from npm, clone from a hosted git provider, and send telemetry home. For a bank, a defense supplier, a hospital, or any team whose policy says production does not talk to the outside, that assumption rules the platform out before the evaluation starts.

This post explains what air-gapped and restricted-network deployment means in practice, which connections you have to account for, and how self-hosted Ploy fits inside that boundary.

## Air-gapped, restricted, private: three different things

The terms get used loosely. They describe different levels of control.

| Model               | Inbound from internet  | Outbound to internet        | Typical use                                  |
| ------------------- | ---------------------- | --------------------------- | -------------------------------------------- |
| **Private network** | Blocked or VPN only    | Open                        | Internal tools, staging                      |
| **Restricted**      | Blocked or allowlisted | Allowlist of specific hosts | Regulated production, financial services     |
| **Air-gapped**      | None                   | None                        | Defense, critical infrastructure, classified |

Most enterprises that ask for "air-gapped" need the restricted model: nothing gets in, and what goes out is a short, reviewed list. A true air gap, with no route at all, is rarer and costs more to operate, because every update arrives by a controlled transfer.

## Why restrict outbound traffic at all

Inbound firewalls are standard. Outbound control is where most networks are weak, and it is what stops an intrusion from becoming a breach.

Nearly every incident in [our supply chain write-up](/blog/ci-cd-supply-chain-attacks-build-pipeline) ended the same way: code running inside a build or a server collected secrets and sent them out over ordinary HTTPS. A malicious package that cannot open a connection to its operator has stolen nothing. The same applies to an AI-driven attacker who gets code execution: with no outbound route, there is no command channel and nowhere to send the data.

## The connections a deployment platform makes

To run a platform in a restricted network, list every outbound connection and decide, for each, whether to mirror it, replace it, or turn it off.

| Connection                | Default                                                | Inside your perimeter                                                                              |
| ------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Platform container images | Pulled from `ghcr.io/meetploy`                         | Mirror pinned release tags into your internal registry                                             |
| Source code               | GitHub App and webhooks                                | [Ploy Git](https://docs.meetploy.com/platform/ploy-git), a repository hosted by your Ploy instance |
| Build dependencies        | Public npm registry                                    | Your internal package mirror, set per project with a standard `.npmrc`                             |
| Build toolchains          | Node.js and package manager versions fetched on demand | Versions you support, installed ahead of time in the build image you mirror                        |
| Project databases         | SQLite files on your storage (`basic`)                 | Already local. The optional Turso Cloud mode stays off                                             |
| File storage              | Any S3-compatible bucket                               | An S3-compatible store you run                                                                     |
| Sandboxes                 | Docker on your sandbox host                            | Already local. The optional hosted sandbox provider stays off                                      |
| Sign-up IP screening      | AbuseIPDB, only when an API key is set                 | Leave the key unset and the check is skipped                                                       |
| AI models                 | Model providers through the AI gateway                 | Allowlist the provider endpoints you approve, or leave the gateway unused                          |
| TLS certificates          | Public ACME                                            | Certificates from your internal CA at your reverse proxy                                           |
| DNS                       | Your DNS                                               | Your internal DNS, with a wildcard record for deployment hostnames                                 |

Ploy does not ship a single "air-gap mode" switch, and we would be suspicious of any platform that claims one. A restricted install is this list, worked through against your policy. Some rows are configuration. Others, such as dashboard sign-in, which uses a GitHub OAuth App by default, depend on what identity and source control you run internally. That is the work we do with enterprise customers during the architecture review.

## What stays inside by design

Several properties of self-hosted Ploy matter more once the network is locked down:

- **A small public surface.** Only the dashboard, the API, and the deployment handler accept traffic from outside the service network. The internal API, database service, broker, and sandbox control plane stay private. The bundled Compose files do this by not publishing those ports, and on Kubernetes you enforce it with NetworkPolicies.
- **Egress filtering for untrusted code.** With network isolation on, Docker sandboxes get a per-project network whose only way out is a filtering proxy that denies local and private IP ranges. Anything further is an explicit `host:port` allowlist you control.
- **Builds on their own network.** Build sandboxes use a separate network and egress proxy, and never receive the platform's own credentials.
- **Everything is on your disks.** Code, environment variables, databases, build artifacts, and logs live on storage you own, with retention you set.
- **Readable source.** The platform is open source, so your security team can verify what it connects to instead of taking our word for it.

## Operating it

A restricted install changes a few routines:

- **Updates** arrive as pinned image tags that you pull through your registry mirror on your schedule, after your own review.
- **Dependency updates** go through your package mirror, which is also where you scan and quarantine new versions before any build can install them.
- **Monitoring** uses your stack. Nothing needs to report to us.
- **Support** works without access to your environment. We work from the logs and diagnostics you choose to share.

The developer experience does not change. Teams still write a `ploy.yaml`, push a branch, and get a preview URL, a production deployment, and a rollback, inside your network.

## How we help

Enterprise customers do not do this alone:

1. **Discovery.** You walk us through your workloads, your network policy, and where things have to run.
2. **Architecture and security review.** We map every connection above to your environment and answer your security team's questions, with the source code open in front of them.
3. **Pilot.** One real workload moves over, with onboarding from the engineers who build Ploy.
4. **Production.** Contract, SLA, and DPA, then go-live with 24/7 premium support and upgrade help.

## Frequently Asked Questions

### Can Ploy run without internet access?

The platform's own services run on your infrastructure and do not need to reach us. Builds need a package registry and a git remote, which can both be internal. How far you restrict the rest depends on which optional integrations you use, and we scope that with you.

### Can we deploy without GitHub?

Yes. Ploy Git is a repository hosted by your Ploy instance that accepts plain `git push`, so source code and deployments stay on your network.

### Does a restricted network slow developers down?

Not day to day. Push to deploy, previews, and rollbacks work the same way. The extra work is in updates and dependency intake, which pass through your mirror and review.

### Which infrastructure does self-hosted Ploy support?

Bare metal, AWS, GCP, Azure, or any container host, with Docker Compose or an orchestrator such as Kubernetes.

## Next steps

- **[Talk to us about Ploy Enterprise](/enterprise)** and bring your network policy
- Read the [self-host guide](https://docs.meetploy.com/self-host)
- Read [multi-tenant, dedicated, or self-hosted](/blog/multi-tenant-vs-single-tenant-vs-self-hosted)
