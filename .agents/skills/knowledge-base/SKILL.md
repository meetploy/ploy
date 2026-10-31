---
name: knowledge-base
description: Write a new Ploy docs page documenting a dashboard or CLI surface, with light + dark screenshots. Use when the user says "knowledge base page", "KB page", "docs page with screenshots", "document the <X> dashboard page", or asks for docs covering a dashboard page, guide, or walkthrough that needs screenshots.
---

# Knowledge Base Page

Write a docs page that documents one surface of the product — a dashboard page, a guide, or an integration walkthrough — take matching light/dark screenshots against local dev, and register the page in the section index.

- Page: `apps/docs/content/<section>/<slug>.mdx` (or `apps/docs/content/<slug>.mdx` for a top-level page)
- Screenshots: `apps/docs/public/guides/<slug>/<shot>.png` + `apps/docs/public/guides/<slug>/<shot>-dark.png`
- Registration: the `pages` array in that section's `meta.json` (and the root `apps/docs/content/meta.json` if you added a new section)

## Prerequisites

- Load `.agents/skills/local-test-environment/SKILL.md`; run `pnpm local:setup` then `pnpm local:dev` for an isolated UI (:3002) and API (:4002), with local Ploy Git source storage and MinIO deployment storage. Do not reset the shared stack with `pnpm setup`. Start Docs separately on :3005 only if needed.
- Playwright MCP for screenshots. If the browser is unavailable, report that limitation; do not invent screenshots or confuse it with an auth blocker.
- **A local account**: sign in at `http://localhost:3002/login` with `admin@example.com` / `ploy-local-password`. The seed provides a verified owner account with a real password credential; no GitHub or email delivery is needed. For a fresh signup, `pnpm local:invite` prints a new one-use signup link. Do not rely on invite `555` remaining unused. Run `pnpm local:check` before browser work to verify login/signup and storage readiness.
- URL patterns: org-level pages are `/dashboard/<orgId>/<page>` (e.g. `databases`, `domains`, `logs`, `workflows`, `settings`), project pages are `/dashboard/<orgId>/<projectId>/...`, and deployments live at `/deployment/<deploymentId>`. The seeded org is `test-org-id` with project `test-project-id`.

## Step 1 — Understand the page

Never write from guesswork. Read the actual implementation first:

- Find the route under `apps/ui/src/app/dashboard/[orgId]/...` and read the page plus its main components.
- Note every column, field, action, dialog, empty state, limit, and plan gate the page exposes. Tables and callouts in the doc must match the real UI exactly — never invent fields, limits, or prices.
- Destructive actions are owner/admin-only by repo policy (`canManageOrganization()`); if the page has any, say who can perform them and what the confirmation requires.
- Check whether the seeded data actually populates the page. If a table renders empty, create data through the UI/API first so the screenshot shows a realistic state.

## Step 2 — Take screenshots (Playwright MCP)

Match the look of the existing shots in `apps/docs/public/guides/`:

1. Resize the viewport to **1440×900** (`browser_resize`).
2. Log in at `http://localhost:3002/login`, then navigate to the target page.
3. **Collapse the sidebar to icons** if the page has one — click the "Toggle Sidebar" control in the header.
4. **Hide dev chrome** via `browser_evaluate`:

   ```js
   () => {
     const style = document.createElement("style");
     style.textContent =
       "button[aria-label='Open Tanstack query devtools'], nextjs-portal, [data-nextjs-dev-tools-button], [data-next-badge-root] { display: none !important; }";
     document.head.appendChild(style);
     const tsq = document.querySelector(
       "button[aria-label='Open Tanstack query devtools']",
     );
     if (tsq) {
       const holder = tsq.closest("div");
       if (holder) holder.style.display = "none";
     }
   };
   ```

5. **Light shots**: `browser_take_screenshot` with `{ type: "png", scale: "css", fullPage: true, filename: "<shot>.png" }` for the main page. For dialogs or focused sub-views, open them and take a viewport shot (no `fullPage`).
6. **Dark shots**: `browser_evaluate` → `localStorage.setItem("theme", "dark")`, navigate to the page again (full reload), re-inject the CSS from step 4 and re-collapse the sidebar if it reset, then repeat the same screenshots as `<shot>-dark.png`. Verify dark mode took effect (`document.documentElement.classList.contains("dark")`).
7. Move the PNGs from the Playwright output directory (the tool result shows the saved path — the MCP server can only write under the repo's `.playwright-mcp/`) into `apps/docs/public/guides/<slug>/`.

Do not compress the PNGs manually — image-actions optimizes them on the PR.

Every shot referenced from MDX MUST have both the light file and its `-dark` twin, or one theme renders a broken image.

**Never screenshot anything containing real user data** — use only locally seeded or self-created accounts, projects, and deployments. Blur or re-shoot anything showing a token, API key, or third-party email address.

## Step 3 — Write the MDX page

Read one or two existing pages under `apps/docs/content/` (e.g. `workflows/index.mdx` or `workers/cron.mdx`) and mirror their tone. Structure:

```mdx
---
title: <Page Name as it appears in the dashboard nav>
description: <One line: what the page lets you do>
icon: <LucideIconName, e.g. Database, GitBranch, Activity>
---

import { Callout } from "fumadocs-ui/components/callout";

# <Page Name>

<Opening paragraph: what the page is for and why you'd use it — one or two
sentences, benefit-led.>

<ThemedImage
  alt="<Page Name>"
  lightSrc="/guides/<slug>/overview.png"
  darkSrc="/guides/<slug>/overview-dark.png"
/>

## <Task-led section, e.g. "Creating a database">

<Short instructions. Bold UI element names like **Create Database**.>
```

House style:

- **`ThemedImage` takes `lightSrc` and `darkSrc`** (not a `basePath`), plus `alt` and an optional `caption`. It is registered globally in `apps/docs/mdx-components.tsx`, so **do not import it**. `Callout` and other fumadocs components **do** need an explicit import.
- **One `ThemedImage` right after the intro** showing the whole page; more for dialogs and sub-views where they help.
- **Use a table** for column/field references (Field | Description).
- **Callouts**: `type="info"` for plan gating, `type="warn"` for one-time secrets or destructive actions.
- **State real limits and behaviors** (exact counts, status codes, prefixes) taken from the code in Step 1.
- **Cross-link** related docs pages with root-relative links (e.g. `/databases`, `/cli`).
- Never mention wrangler, workerd, or Cloudflare tooling — the public surface is `ploy.yaml` and the `@meetploy/*` packages.
- No screenshots of raw JSON/API responses — use a `bash`/`curl` fenced block instead.

## Step 4 — Register the page

The page is invisible in the sidebar without this. Add `"<slug>"` to the `pages` array in the section's `apps/docs/content/<section>/meta.json`, positioned to mirror the dashboard sidebar order. If you created a new section directory, also add it to the root `apps/docs/content/meta.json` (with a `"---Section Title---"` separator if it starts a new group).

## Step 5 — Validate and commit

```bash
pnpm format
turbo run build --filter=docs
```

The docs build fails on broken frontmatter, bad imports, or missing meta entries. Spot-check both themes at `http://localhost:3005/<section>/<slug>` if the docs dev server is running.

Commit with a conventional message (≤50-char title), e.g. `docs: add databases dashboard page`. Include the PNGs in the same commit.
