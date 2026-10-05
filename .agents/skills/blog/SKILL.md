---
name: blog
description: Write a new Ploy blog post in the house style, draft the prose with the copywriting skill, and produce its OpenGraph image. Use when the user says "blog", "blog post", "write a blog post", "draft a blog", "add a blog post", "publish a blog", or "write an article" for the marketing site. For shipped-feature release notes use the `changelog` skill instead.
---

# Blog

Write a public blog post for Ploy, in the house style, with the prose drafted/polished by the `copywriting` skill.

This skill is the blog counterpart of the `changelog` skill. The difference: blog posts are longer SEO/marketing content (guides, comparisons, announcements, engineering deep-dives) rather than short release notes, and the prose is run through the `copywriting` skill.

## What you need first

Before writing, understand the topic concretely. Never invent prices, limits, capabilities, or quotes.

- If the post documents a feature, read the relevant docs page under `apps/docs/content/` and inspect the shipping PR/commit (`git show <sha> --stat`, then the changed UI/API/handler files) to confirm exact behavior, `ploy.yaml` keys, field names, error codes, and **plan gating** (free vs Pro vs Enterprise vs self-host).
- If it's a comparison or guide, gather the concrete facts you'll cite (real numbers, real product names, real endpoints). Comparisons against other platforms must be fair and verifiable — check the competitor's current public docs rather than relying on memory.
- Decide the **primary SEO keyword/phrase** the post should rank for (e.g. "self-hosted Vercel alternative", "serverless SQLite"). It belongs in the title, the summary, an early paragraph, and at least one `##` header.

## Where entries live

- Entries: `apps/ui/src/content/blog/<YYYY-MM-DD>-<kebab-slug>.md`
- Images: `apps/ui/public/blog/<kebab-slug>.png`
- Schema is enforced by `apps/ui/content-collections.ts`. Required: `id`, `slug`, `date`, `title`, `summary`. Optional: `draft`, `categories` (defaults `[]`), `image` (`src`/`alt`/`width`/`height` — all four required if `image` is present at all).

## Step 1 — Pick the date, id, slug, categories

- **Date**: today, `YYYY-MM-DD`. Posts sort by date descending, so this puts it at the top of the listing.
- **slug**: short kebab-case, keyword-focused (e.g. `serverless-sqlite`). Must match the filename suffix and the `image.src` filename, and becomes the URL `/blog/<slug>`.
- **id**: the next integer after the current highest, as a string — the same convention as the changelog. Confirm with:
  ```bash
  grep -h '^id:' apps/ui/src/content/blog/*.md | sed 's/[^0-9]//g' | sort -n | tail -1
  ```
- **categories**: reuse an existing category so the listing filters stay clean; only invent one if nothing fits. Check current usage:
  ```bash
  grep -h '^categories:' apps/ui/src/content/blog/*.md | sort | uniq -c | sort -rn
  ```
  Sensible set when starting from empty: `Guides`, `Announcements`, `Product`, `Engineering`, `Integrations`. Combine when it fits (e.g. `["Guides", "Engineering"]`). Category pages render at `/blog/category/<category>`, so keep the casing consistent across posts.

## Step 2 — Draft the prose with the copywriting skill

Invoke the **`copywriting`** skill (via the Skill tool) to draft and tighten the body copy. Give it: the topic, the primary keyword, the target reader, the key facts you gathered, and the voice notes below. Iterate on its output, then drop the result into the markdown body.

Read the two or three most recent files in `apps/ui/src/content/blog/` before writing and mirror their structure.

### House style

- **Lead with the problem, then the fix.** Open by naming the pain concretely; then state what Ploy does about it. Bold the product name once: **Ploy**.
- **Benefits over features, specific over vague.** Real numbers, real endpoints, real package names (`@meetploy/start`, `@meetploy/cli`). No "seamless", "revolutionary", "streamline".
- **Confident and plain.** Active voice, short paragraphs, no exclamation points, no "very/really/simply".
- **Scannable structure.** `##` section headers (verb-led or outcome-led), bullets and tables for options/comparisons, fenced code blocks for any `ploy.yaml`, CLI, `curl`, or TypeScript example.
- **State plan gating explicitly** when a capability is gated, and note when self-hosting makes it free.
- **SEO conventions** (the main difference from changelog): work the primary keyword into the title, the `summary`, the first 1–2 paragraphs, and a header. Add a short **"Frequently Asked Questions"** section with 2–4 `###` question headers near the end (these target long-tail queries). Link to related internal posts and docs (e.g. `/blog/<slug>`, `https://docs.meetploy.com/...`).
- **Close with a CTA block**: 2–3 bullets linking to signup, the relevant docs, and one related post — e.g. `**[Try Ploy free](https://meetploy.com/signup)**`.
- Plain Markdown only — **no MDX/JSX components**.
- Never mention wrangler, workerd config, or any Cloudflare-specific tooling in public content. Ploy depends on them internally; the public surface is `ploy.yaml` and the `@meetploy/*` packages.

### Frontmatter

```markdown
---
id: "<next-id>"
slug: "<slug>"
date: "<YYYY-MM-DD>"
title: "<Title with the primary keyword, ~4–9 words>"
summary: "<1–3 sentences with the keyword: the problem, what the reader learns, and the plan if gated. This is the OG description and the listing blurb.>"
categories: ["<Category>"]
image:
  src: "/blog/<slug>.png"
  alt: "<Descriptive alt text including the concept the image shows>"
  width: 1536
  height: 1024
---

<body — the copywriting-skill output>
```

## Step 3 — The OpenGraph image

`image` is optional for blog posts, but a post without one falls back to the site-wide card and looks generic when shared. Prefer, in order:

1. **A real product screenshot** when the post walks through the dashboard or CLI — see the `knowledge-base` skill, Step 2, for the capture recipe.
2. **A generated abstract image** for conceptual posts.
3. **Omit `image`** (or point it at `/opengraph.png`) rather than shipping something off-brand.

**`image.width` / `image.height` must match the real pixel dimensions of the file** — verify with `file apps/ui/public/blog/<slug>.png`. Note that `apps/ui/public/blog/blog-introducing-ploy.png` is a leftover asset from another project and is not a style reference; don't copy it.

### Generating one

Target **1536×1024** (3:2 landscape). Write a 2–4 sentence prompt on Ploy's palette — near-black background, deep indigo/blue primary (`oklch(0.488 0.243 264.376)`), the post's concept as a single glowing focal element, glossy 3D render with subtle depth of field and soft reflections. End with **"no text, no words, no letters, no logos, no UI chrome. Wide 3:2 landscape composition, 1536×1024."**

Never let an image model draw the Ploy logo — it hallucinates a wrong mark. If a branded card is wanted, composite `apps/ui/public/logo.png` over the generated background afterward with ImageMagick:

```bash
magick /tmp/<slug>-bg.png apps/ui/public/logo.png -geometry +72+72 -composite apps/ui/public/blog/<slug>.png
file apps/ui/public/blog/<slug>.png   # → PNG image data, 1536 x 1024
```

If you can't generate the image, hand back the prompt in a fenced block plus the save path and say so. The post builds fine without the file.

## Step 4 — Validate

```bash
pnpm format
turbo run build --filter=ui
```

`pnpm format` normalizes the markdown; the `ui` build fails if the frontmatter doesn't match the content-collections schema. Then commit (conventional commit, ≤50-char title), e.g. `docs(blog): add serverless sqlite post`.
