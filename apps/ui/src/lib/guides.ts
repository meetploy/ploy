import { absoluteLinks } from "@/lib/markdown-mirror";
import { canonical } from "@/lib/seo";

import type { Guide } from "content-collections";

export type GuideSection = Guide["section"];

interface GuideSectionInfo {
	/** Used in breadcrumbs, navigation, and the eyebrow above each h1. */
	label: string;
	title: string;
	metaTitle: string;
	description: string;
	intro: string;
}

export const GUIDE_SECTIONS: Record<GuideSection, GuideSectionInfo> = {
	deploy: {
		label: "Deploy",
		title: "Deploy your framework on Ploy",
		metaTitle: "Deploy Next.js and React apps on Ploy",
		description:
			"Hosting guides per framework: what Ploy runs, the ploy.yaml to copy, how to add a database, queue, or cron job, and which features are not supported.",
		intro:
			"Each guide shows the configuration to copy, how to run the app on your machine, and which framework features do not work on Ploy.",
	},
	"use-cases": {
		label: "Use cases",
		title: "What you can build on Ploy",
		metaTitle: "Use cases: websites, APIs, jobs, MCP servers, agents",
		description:
			"Complete examples to copy: a website with a database, background jobs in Next.js, a TypeScript API, an MCP server, a durable AI agent, and agent-led deploys.",
		intro:
			"Each page is a complete small project. Copy the files, run them on your machine, and deploy them with one command.",
	},
	learn: {
		label: "Learn",
		title: "Learn how to build and host web apps",
		metaTitle: "Learn: web apps, databases, and serverless hosting",
		description:
			"Plain explanations with examples: how to build a web app, what a serverless database is, what serverless hosting costs, and where to host a small database.",
		intro:
			"Short explanations of the ideas behind hosting an app, with prices from each provider's own page and a date on every number.",
	},
};

export const GUIDE_SECTION_KEYS = Object.keys(GUIDE_SECTIONS) as GuideSection[];

export function isGuideSection(value: string): value is GuideSection {
	return Object.hasOwn(GUIDE_SECTIONS, value);
}

export async function getGuides(section?: GuideSection): Promise<Guide[]> {
	const { allGuides } = await import("content-collections");
	return allGuides
		.filter((guide) => !section || guide.section === section)
		.sort(
			(a, b) =>
				GUIDE_SECTION_KEYS.indexOf(a.section) -
					GUIDE_SECTION_KEYS.indexOf(b.section) || a.order - b.order,
		);
}

export async function getGuide(section: GuideSection, slug: string) {
	const guides = await getGuides(section);
	return guides.find((guide) => guide.slug === slug);
}

export function guidePath(guide: Pick<Guide, "section" | "slug">) {
	return `/${guide.section}/${guide.slug}`;
}

const DEPLOY_MARKER = "<!-- deploy -->";

function deploySection(project: string) {
	return `## Put it online

You need a [Ploy account](/signup). Sign-up asks for a card and starts 7 free days of the Pro plan. After that Pro is $10 per month, and nothing is charged if you cancel before the 7 days end.

\`\`\`bash
npx @meetploy/cli auth login
npx @meetploy/cli api org list
npx @meetploy/cli api project create ${project} --source ploy --org <org-id>
git init -b main && git add -A && git commit -m "First version"
npx @meetploy/cli push --project <project-id>
\`\`\`

\`auth login\` opens a browser once. The other commands print the ids you need for the next one. The push builds the project, applies the migrations, and puts the app on an HTTPS address, which \`npx @meetploy/cli api deployment list --project <project-id>\` shows. Later changes need only a commit and the last command.

\`git init -b main\` is for a project that is not a git repository of its own yet; without it, \`git add\` fails or puts the files into a repository around the folder. The branch name matters: \`main\` goes live, and a push from any other branch gives only a preview.

If your code is on GitHub, connect the repository in the dashboard instead. Every push then deploys, and every branch gets its own preview address.`;
}

/** The guide's markdown with the shared deploy section filled in. */
export function guideBody(guide: Guide) {
	const { project } = guide;
	return project
		? guide.content.replace(DEPLOY_MARKER, () => deploySection(project))
		: guide.content;
}

export function guideMarkdown(guide: Guide) {
	const links = [...guide.docs, ...guide.related]
		.map((link) => `- [${link.label}](${link.href})`)
		.join("\n");

	return absoluteLinks(
		[
			`# ${guide.title}`,
			guide.answer,
			guideBody(guide),
			`## Related\n\n${links}`,
			`Last updated ${guide.updated}.`,
		].join("\n\n"),
	);
}

export async function guideHubMarkdown(section: GuideSection) {
	const info = GUIDE_SECTIONS[section];
	const guides = await getGuides(section);

	return [
		`# ${info.title}`,
		info.intro,
		guides
			.map(
				(guide) =>
					`- [${guide.title}](${canonical(guidePath(guide))}.md): ${guide.description}`,
			)
			.join("\n"),
	].join("\n\n");
}
