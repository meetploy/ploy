---
id: "7"
slug: "monorepo-projects"
date: "2026-05-04"
title: "Multiple Projects per Repository"
summary: "Every ploy.yaml in a repository is now its own Ploy project, detected automatically with no monorepo flag. Projects share databases, queues, and workflows by name, and ploy dev from the repo root runs them all together."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

An API, a web app, and a background worker often live in one repository, but deploying them separately meant one repository per app or a `monorepo: true` flag that still produced a single project. **Multi-project monorepos** turn each `ploy.yaml` into its own independently deployed project.

## Detected automatically

A repository is treated as a monorepo when it has workspace files such as `pnpm-workspace.yaml`, `turbo.json`, or a `package.json` with `workspaces`, or when it contains more than one `ploy.yaml`. Each project's name defaults to its directory.

```
my-app/
├── apps/
│   ├── api/ploy.yaml    # project "api"
│   └── web/ploy.yaml    # project "web"
└── pnpm-workspace.yaml
```

When you connect the repository, the dashboard lists every `ploy.yaml` it found and you choose which ones to enable.

## Deploys per project

- Each enabled `ploy.yaml` deploys as its own project, with its own deployments.
- A new `ploy.yaml` shows up as a detected project and does not deploy until you enable it.
- Dependencies install from the repository root, so workspace packages resolve.

## Shared resources

Bindings are matched by resource name. Two projects that bind `DB: default` read and write the same database, locally and in production. If two projects both ship migrations for the same resource, Ploy stops with both project names so you can pick one owner.

## One `ploy dev` for everything

Run `ploy dev` from the repository root to start every project with one shared `.ploy/` state directory and one local dashboard. Ports are allocated automatically, and `--project=api,web` starts a subset. An optional `ploy-workspace.yaml` excludes paths such as `examples/**` and sets port ranges.

**`monorepo: true` has been removed.** Delete it from your `ploy.yaml`; validation points out any that remain.

---

**[Monorepo docs →](https://docs.meetploy.com/platform/monorepos)** | **[Configuration reference →](https://docs.meetploy.com/platform/configuration)**
