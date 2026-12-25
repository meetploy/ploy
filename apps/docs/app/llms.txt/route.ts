import { source } from "@/lib/source";

import type { InferPageType } from "fumadocs-core/source";

// cached forever
export const revalidate = false;

const SITE_URL = "https://meetploy.com";
const DOCS_URL = "https://docs.meetploy.com";

type Page = InferPageType<typeof source>;

// Sections in sidebar order (content/meta.json), keyed by the first URL segment.
const SECTIONS: { key: string; title: string }[] = [
	{ key: "", title: "Getting started" },
	{ key: "platform", title: "Platform: ploy.yaml, deploys, environments" },
	{ key: "workers", title: "Workers: HTTP, cron, timers, state, cache, files" },
	{ key: "databases", title: "Databases" },
	{ key: "queues", title: "Queues" },
	{ key: "workflows", title: "Workflows" },
	{ key: "ai", title: "AI gateway" },
	{ key: "auth", title: "Auth" },
	{ key: "email", title: "Email" },
	{ key: "sandboxes", title: "Sandboxes" },
	{ key: "nextjs", title: "Next.js" },
	{ key: "start", title: "Ploy Start (type-safe APIs)" },
	{ key: "vite", title: "Vite and TanStack Start" },
	{ key: "cli", title: "CLI" },
	{ key: "agent-sdk", title: "Agent SDK" },
	{ key: "agent-setup", title: "Coding agents" },
	{ key: "self-host", title: "Self-hosting" },
];

const SECTION_ALIASES: Record<string, string> = {
	"sign-up": "",
	"tanstack-start": "vite",
	"ai-skills": "agent-setup",
	"self-host-quickstart": "self-host",
};

/** What people ask an agent to do, and the page that answers it. */
const TASKS: { task: string; path: string; config: string }[] = [
	{
		task: "Deploy a Next.js app",
		path: "/nextjs",
		config: "`kind: nextjs`",
	},
	{
		task: "Deploy a React app built with Vite",
		path: "/vite",
		config: "`kind: static`, or `kind: dynamic` with an API",
	},
	{
		task: "Build an API or webhook handler",
		path: "/workers",
		config: "`kind: dynamic`",
	},
	{
		task: "Add a SQL database",
		path: "/databases",
		config: "`db: { DB: my_app }`",
	},
	{
		task: "Run work in the background",
		path: "/queues",
		config: "`queue: { TASKS: tasks }`",
	},
	{
		task: "Run code on a schedule",
		path: "/workers/cron",
		config: '`cron: { NIGHTLY: "0 2 * * *" }`',
	},
	{
		task: "Run a multi-step job that survives failures",
		path: "/workflows",
		config: "`workflow: { FLOW: my_flow }`",
	},
	{ task: "Add user sign-in", path: "/auth", config: "`auth:`" },
	{
		task: "Store uploaded files",
		path: "/workers/file-storage",
		config: "`fs: { FILES: uploads }`",
	},
	{ task: "Call an AI model", path: "/ai", config: "`ai: true`" },
	{
		task: "Look up any ploy.yaml key",
		path: "/platform/configuration",
		config: "",
	},
	{
		task: "Deploy from the command line, without GitHub",
		path: "/cli/git",
		config: "",
	},
];

function markdownUrl(url: string) {
	return `${DOCS_URL}${url === "/" ? "/index" : url}.md`;
}

function sectionKey(page: Page): string {
	const first = page.url.split("/").filter(Boolean)[0] ?? "";
	const key = SECTION_ALIASES[first] ?? first;
	return SECTIONS.some((section) => section.key === key) ? key : "";
}

export function GET() {
	const grouped = new Map<string, string[]>();
	for (const page of source.getPages()) {
		const key = sectionKey(page);
		const line = `- [${page.data.title}](${markdownUrl(page.url)})${page.data.description ? `: ${page.data.description}` : ""}`;
		grouped.set(key, [...(grouped.get(key) ?? []), line]);
	}

	const sections = SECTIONS.filter((section) => grouped.has(section.key))
		.map(
			(section) =>
				`## ${section.title}\n\n${(grouped.get(section.key) ?? []).join("\n")}`,
		)
		.join("\n\n");

	const tasks = TASKS.map(
		({ task, path, config }) =>
			`- ${task}: ${config ? `${config}, ` : ""}[docs](${markdownUrl(path)})`,
	).join("\n");

	const content = `# Ploy

> Ploy is a serverless cloud for TypeScript apps. One \`ploy.yaml\` describes the app and the database, queues, cron, workflows, file storage, and auth it needs; every push builds and deploys it. It does not run Docker containers or languages other than JavaScript and TypeScript.

## Start here

Create a project and run it on this machine. No account is needed until you deploy:

\`\`\`bash
npx @meetploy/cli init my-app -t nextjs   # or: -t worker, -t nextjs-auth
cd my-app
npm install
npm run dev
\`\`\`

Deploy it from the command line. This needs a Ploy account: a person signs up at ${SITE_URL}/signup, adds a card, and gets 7 days of the Pro plan free, then pays $10 per month.

\`\`\`bash
npx @meetploy/cli auth login                                  # opens a browser once
npx @meetploy/cli api org list --json                         # organization id
npx @meetploy/cli api project create my-app --source ploy --org <org-id> --json
git init -b main && git add -A && git commit -m "First version"
npx @meetploy/cli push --project <project-id>                 # builds and deploys
npx @meetploy/cli api deployment list --project <project-id>  # status
\`\`\`

\`git init -b main\` is for a project that is not a git repository of its own yet; without it, \`git add\` fails or puts the files into a repository around the folder. The branch name matters: \`main\` goes live, and a push from any other branch gives only a preview.

Without a browser, set \`PLOY_API_TOKEN\` to the \`accessToken\` that \`ploy auth login\` stored in \`~/.ploy/config.json\` on another machine. It is valid for 30 days.

## Common tasks

${tasks}

The AI gateway behind \`ai: true\` is part of the Pro plan. A price for model usage is not published yet.

## Reading these docs

- Every page has a markdown version: append \`.md\` to its URL. The links below already point there.
- [Agent setup](${DOCS_URL}/agent-setup/prompt.md): installs the Ploy skill and CLI, and sums up the platform in one page.
- \`npx skills add https://docs.meetploy.com\` installs the Ploy skill on its own.
- [llms-full.txt](${DOCS_URL}/llms-full.txt): every page in one file, more than 150,000 tokens. Prefer single pages.
- [Pricing](${SITE_URL}/pricing.md) and [what Ploy is compared with](${SITE_URL}/llms.txt) are on the main site.

${sections}
`;

	return new Response(content, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
		},
	});
}
