import { source } from "@/lib/source";

import type { InferPageType } from "fumadocs-core/source";

// cached forever
export const revalidate = false;

const SITE_URL = "https://meetploy.com";
const DOCS_URL = "https://docs.meetploy.com";

type Page = InferPageType<typeof source>;

// Section headings in the order they should appear, mirroring the sidebar
// (apps/docs/content/meta.json). Pages whose first URL segment isn't mapped
// below fall back to "Getting Started".
const SECTIONS: { key: string; title: string }[] = [
	{ key: "", title: "Getting Started" },
	{ key: "cli", title: "CLI" },
	{ key: "start", title: "Ploy Start SDK" },
	{ key: "nextjs", title: "Next.js" },
	{ key: "vite", title: "Vite & TanStack Start" },
	{ key: "features", title: "Features" },
	{ key: "agent-sdk", title: "Agent SDK" },
	{ key: "ai-skills", title: "AI Tooling" },
	{ key: "self-host", title: "Self-Hosting" },
];

// Top-level pages that belong to a section named after a different slug.
const SECTION_ALIASES: Record<string, string> = {
	"tanstack-start": "vite",
	"agent-setup": "ai-skills",
	"self-host-quickstart": "self-host",
};

function sectionKey(page: Page): string {
	const first = page.url.split("/").filter(Boolean)[0] ?? "";
	const key = SECTION_ALIASES[first] ?? first;
	return SECTIONS.some((s) => s.key === key) ? key : "";
}

export async function GET() {
	const pages = source.getPages();

	const grouped = new Map<string, string[]>();
	for (const page of pages) {
		const key = sectionKey(page);
		const line = `- [${page.data.title}](${DOCS_URL}${page.url})${page.data.description ? `: ${page.data.description}` : ""}`;
		const existing = grouped.get(key);
		if (existing) {
			existing.push(line);
		} else {
			grouped.set(key, [line]);
		}
	}

	const docSections = SECTIONS.filter((s) => grouped.has(s.key))
		.map((s) => `## ${s.title}\n\n${grouped.get(s.key)!.join("\n")}`)
		.join("\n\n");

	const content = `# Ploy

> Ploy is an open-source, self-hostable serverless deployment platform. Connect a GitHub repository for automatic builds and branch deployments, run serverless workers with SQLite databases, message queues, and durable workflows, and ship AI-powered apps through a built-in OpenAI-compatible gateway. Managed user auth and a local development emulator are included.

## Key facts

- GitHub integration with automatic builds and branch-based deployments, including deployment status tracking and build logs.
- Serverless workers with fast cold starts, per-worker SQLite databases, message queues, durable workflows, file storage, cron, and timers.
- Built-in OpenAI-compatible AI gateway and managed user authentication (email/password, sessions, React components).
- Develop locally with the \`@meetploy/cli\` (\`ploy dev\`, \`ploy build\`) and \`@meetploy/emulator\`; build workers with the \`@meetploy/start\` SDK and integrate with \`@meetploy/nextjs\`.
- Open source and self-hostable via Docker/Kubernetes, or use the managed cloud. Docs: ${DOCS_URL} · Site: ${SITE_URL}

## Product pages

- [Home](${SITE_URL}): Open-source serverless deployment platform.
- [Pricing](${SITE_URL}/pricing): Plans and pricing.
- [Changelog](${SITE_URL}/changelog): What shipped recently.
- [Blog](${SITE_URL}/blog): Guides and announcements.

## For LLMs

- [Agent setup prompt](${DOCS_URL}/agent-setup/prompt.md): Instructions for an AI coding agent to install the Ploy skills and CLI and learn the platform.
- [llms-full.txt](${DOCS_URL}/llms-full.txt): The full text of every page below, concatenated into one file.
- Append \`.mdx\` to any docs URL (or prefix it with \`/llms.mdx\`) to fetch that page as raw markdown.

${docSections}`;

	return new Response(content, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
		},
	});
}
