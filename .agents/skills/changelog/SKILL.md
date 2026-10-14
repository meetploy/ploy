---
name: changelog
description: Write a new Ploy changelog entry. Use when the user says "changelog", "changelog entry", "write a changelog", "add a changelog", "announce this feature", or asks to document a shipped feature for the public changelog. Produces the dated markdown file under apps/ui/src/content/changelog plus its OpenGraph image.
---

# Changelog

Write a public changelog entry for Ploy, in the house style, and produce (or hand off) its OpenGraph image.

For longer SEO/marketing content — guides, comparisons, engineering deep-dives — use the `blog` skill instead. Changelog entries are short release notes for something that already shipped.

## What you need first

Before writing, make sure you understand the feature concretely. If the user only gave a feature name, find the facts — don't guess:

- Read the relevant docs page under `apps/docs/content/` (e.g. `workers/`, `databases/`, `platform/`, `cli/`, `start/`).
- Inspect the shipping commit/PR if one is referenced: `git show <sha> --stat`, then read the changed UI/API/handler files for the exact user-facing behavior.
- Confirm plan gating (free vs Pro vs Enterprise vs self-host), exact `ploy.yaml` keys, field names, error codes, and any limits. The changelog must be accurate — never invent prices, limits, or capabilities.

## Where entries live

- Entries: `apps/ui/src/content/changelog/<YYYY-MM-DD>-<kebab-slug>.md`
- Images: `apps/ui/public/changelog/<kebab-slug>.png`
- Schema is enforced by `apps/ui/content-collections.ts` — every frontmatter field below is required except `draft`. Note that `image` is **required** for changelog entries (unlike blog posts, where it is optional).

## Step 1 — Pick the date, id, and slug

- **Date**: today, `YYYY-MM-DD`. Entries sort by date descending, so this puts the entry at the top.
- **id**: the next integer after the current highest, as a string. Find it with:
  ```bash
  grep -h '^id:' apps/ui/src/content/changelog/*.md | sed 's/[^0-9]//g' | sort -n | tail -1
  ```
- **slug**: short kebab-case, feature-focused (e.g. `sql-statement-limits`). The slug must match the filename suffix and the `image.src` filename, and becomes the URL `/changelog/<slug>`.

## Step 2 — Write the markdown file

Frontmatter (YAML), then the body. Entries are plain Markdown — **no MDX/JSX components** (no `<Callout>`); use bold inline notes instead.

```markdown
---
id: "<next-id>"
slug: "<slug>"
date: "<YYYY-MM-DD>"
title: "<Title Case, ~3–7 words>"
summary: "<1–3 sentences: what shipped, the concrete benefit, and the plan if gated. This is the OG description and the listing blurb.>"
image:
  src: "/changelog/<slug>.png"
  alt: "<Descriptive alt text: the feature and what the image shows>"
  width: 1536
  height: 1024
---

<Opening paragraph: the problem this solves, then the one-line statement of what shipped. Bold the feature name once.>

## <Section header — verb-led or outcome-led>

<Body. Prefer a table for field/option references and a fenced code block for a ploy.yaml or API example.>

---

**[<Docs link> →](https://docs.meetploy.com/...)** | **[<Secondary CTA> →](https://meetploy.com/...)**
```

### House style

Read the two or three most recent files in `apps/ui/src/content/changelog/` before writing. The seed entry (`2025-05-01-gateway-v1-launch.md`) predates this style — follow the rules below rather than copying its emoji-and-bullet-list shape.

- **Lead with the problem, then the fix.** First paragraph names the pain; the next sentence states what shipped.
- **Benefits over features, specific over vague.** "cold starts under 50ms", "rejected with `400` before the build starts" — not "improved efficiency".
- **Confident and plain.** Active voice. No exclamation points. No "very/really/simply". No buzzwords ("streamline", "seamless", "revolutionary").
- **Show the code.** Include a realistic `ploy.yaml` snippet, `ploy` CLI invocation, or `curl` example when there's a config- or request-level change.
- **Use a table** for fields, options, limits, or tiers.
- **State plan gating explicitly** (e.g. "Available on the **Pro plan**"), and say when something is free for self-hosters.
- **Close with a footer link line**: a docs link and one secondary CTA, separated by `|`, each as `**[Label →](url)**`.
- Keep section headers at `##`. Keep it scannable — short paragraphs, bullets for lists of behaviors.

## Step 3 — The OpenGraph image

In preference order:

1. **A real product screenshot.** For dashboard-visible features this is the best option and matches the existing entries (`apps/ui/public/changelog/dashboard-ui.png`). Capture it against local dev at 1440×900 with the sidebar collapsed and dev chrome hidden — see the `knowledge-base` skill, Step 2, for the exact recipe.
2. **A generated abstract image**, for features with no UI surface (runtime, CLI, protocol changes).
3. **Fall back to `/opengraph.png`**, the site-wide card, if neither is available. It is a valid value for `image.src` and the existing entries use it.

**Whatever you use, `image.width` / `image.height` must match the real pixel dimensions of the file** — the schema takes them at face value and a mismatch skews the social card. Check with `file apps/ui/public/changelog/<slug>.png`.

### Generating one

Target **1536×1024** (3:2 landscape): divisible by 16 (a gpt-image-2 requirement) and crops cleanly to the ~1.91:1 social card.

Write a 2–4 sentence prompt on Ploy's palette — near-black background, deep indigo/blue primary (`oklch(0.488 0.243 264.376)`), with the feature's concept as a single glowing focal element (concept over literalism: a glowing container for sandboxes, a branching path for workflows, a queue of stacked cards for queues). Add the render feel: glossy 3D, subtle depth of field, soft reflections, vibrant against the dark background. End with **"no text, no words, no letters, no logos, no UI chrome. Wide 3:2 landscape composition, 1536×1024."** — AI-rendered text and logos are unreliable, and the title already lives on the page.

Hand the prompt back in a fenced block with the save path (`apps/ui/public/changelog/<slug>.png`), or generate it directly if an image API key is available in the environment. The entry builds fine before the file exists; the image just 404s.

## Step 4 — Validate

```bash
pnpm format
turbo run build --filter=ui
```

`pnpm format` normalizes the markdown; the `ui` build fails if the frontmatter doesn't match the content-collections schema. Then commit (conventional commit, ≤50-char title), e.g. `docs(changelog): add sql statement limits entry`.
