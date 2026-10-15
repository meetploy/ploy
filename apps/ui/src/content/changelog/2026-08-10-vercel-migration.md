---
id: "10"
slug: "vercel-migration"
date: "2026-08-10"
title: "Import Projects from Vercel"
summary: "Move a Vercel project to Ploy from the dashboard. Ploy reads its framework, root directory, build command, and production environment variables, connects the same GitHub repository, and starts the first deployment."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

Moving a project between platforms usually means recreating it by hand: copying the build settings, re-entering every environment variable, and hoping nothing was missed. **Import from Vercel** does that copy for you and tells you exactly what it couldn't move.

## How it works

1. Click **Import from Vercel** on your organization's overview page, or from the new project dialog.
2. Paste a Vercel access token. The token stays in your browser tab and Ploy never stores it.
3. Pick a project. Ploy connects its GitHub repository and starts the first deployment. Every push to the default branch deploys from then on.

## What gets imported

| Setting               | How it moves                                                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Framework             | Next.js, Blitz.js, and Nuxt import as dynamic projects; static frameworks such as Astro, Vite, and Gatsby import as static sites |
| Root directory        | Copied as the project's base directory                                                                                           |
| Build command         | Copied as-is                                                                                                                     |
| Environment variables | Production values are imported                                                                                                   |
| Domains               | Listed for you to add to the Ploy project and repoint                                                                            |

## What you'll need to finish

- **Sensitive variables.** Vercel never returns values marked sensitive, so the summary lists them for you to re-enter. Preview-only, development-only, and branch-scoped variables are listed too.
- **Domains.** Add each one to your Ploy project, then update its DNS. Your Vercel deployment keeps serving traffic until you do.
- **Unsupported frameworks.** For frameworks Ploy doesn't build a server for yet, the import warns you first and only the static output is served.

The Vercel project must be connected to a GitHub repository, and your Ploy account needs GitHub connected with the Ploy GitHub App installed on that repository.

---

**[Ploy vs Vercel →](https://meetploy.com/compare/vercel)** | **[Get started →](https://meetploy.com/signup)**
