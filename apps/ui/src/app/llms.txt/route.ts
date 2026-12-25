import { featureList } from "@/app/features/[slug]/_data/features";
import { alternatives } from "@/lib/alternatives";
import { comparisons } from "@/lib/comparisons";
import { getGuides, guidePath } from "@/lib/guides";
import { AI_USAGE_TERMS, PRICING_PLANS } from "@/lib/pricing";
import { canonical, SITE_DESCRIPTION, SITE_ENTITY, SITE_NAME } from "@/lib/seo";

import type { GuideSection } from "@/lib/guides";

export const dynamic = "force-static";

const DOCS_URL = "https://docs.meetploy.com";

/**
 * /llms.txt: a map of the site for AI agents and answer engines, following the
 * llmstxt.org convention. Generated from the same data as the pages it lists,
 * and pointing at their markdown mirrors where one exists.
 */
export async function GET() {
	const { allBlogs } = await import("content-collections");

	const posts = allBlogs
		.filter((entry) => !entry.draft)
		.sort((a, b) => b.date.localeCompare(a.date));

	const plans = PRICING_PLANS.map(
		(plan) =>
			`- ${plan.name}: ${plan.price}${plan.perMonth ? "/month" : ""}. ${plan.description}.`,
	).join("\n");

	const link = (label: string, path: string, note: string) =>
		`- [${label}](${canonical(path)}): ${note}`;

	const guides = await getGuides();
	const guideLinks = (section: GuideSection) =>
		guides
			.filter((guide) => guide.section === section)
			.map((guide) =>
				link(guide.title, `${guidePath(guide)}.md`, guide.description),
			)
			.join("\n");

	const body = `# ${SITE_NAME}

> ${SITE_DESCRIPTION}

${SITE_ENTITY} It deploys Next.js, Vite, and TanStack Start apps, static sites, and TypeScript workers from git, and it is open source under AGPLv3: the managed cloud at meetploy.com and a self-hosted install run the same code. It does not run arbitrary Docker containers, or languages other than TypeScript and JavaScript.

## Start here

Create a project and run it on this machine. No account is needed until you deploy:

\`\`\`bash
npx @meetploy/cli init my-app -t nextjs   # or: -t worker, -t nextjs-auth
cd my-app && npm install && npm run dev
\`\`\`

Deploy it. A person needs an account first (${canonical("/signup")}: card, 7 free days, then $10 per month) and approves the login in a browser once:

\`\`\`bash
npx @meetploy/cli auth login
npx @meetploy/cli api org list --json
npx @meetploy/cli api project create my-app --source ploy --org <org-id> --json
git init -b main && git add -A && git commit -m "First version"
npx @meetploy/cli push --project <project-id>
\`\`\`

\`git init -b main\` is for a project that is not a git repository of its own yet; without it, \`git add\` fails or puts the files into a repository around the folder. The branch name matters: \`main\` goes live, and a push from any other branch gives only a preview.

- [Docs index for agents](${DOCS_URL}/llms.txt): common tasks first, then every docs page as markdown
- [Agent setup](${DOCS_URL}/agent-setup/prompt.md): installs the CLI and the Ploy skill, and sums up the platform in one page
- [ploy.yaml reference](${DOCS_URL}/platform/configuration.md): every configuration key

## Complete examples

${guideLinks("use-cases")}

## Hosting per framework

${guideLinks("deploy")}

## Explanations and price comparisons

${guideLinks("learn")}

## Pricing

${plans}

${AI_USAGE_TERMS}

- [Pricing](${canonical("/pricing.md")}): plans, per-plan limits, and pricing FAQ

## Features

${featureList
	.map((feature) =>
		link(feature.title, `/features/${feature.slug}.md`, feature.summary),
	)
	.join("\n")}

## Comparisons

${comparisons
	.map((comparison) =>
		link(
			`Ploy vs ${comparison.competitor}`,
			`/compare/${comparison.slug}.md`,
			comparison.summary,
		),
	)
	.join("\n")}

## Alternatives

${alternatives
	.map((entry) =>
		link(
			`${entry.competitor} alternatives`,
			`/alternatives/${entry.slug}.md`,
			entry.summary,
		),
	)
	.join("\n")}

## Tutorials

${posts.map((post) => link(post.title, `/blog/${post.slug}.md`, post.summary)).join("\n")}

## Optional

- [About](${canonical("/about")}): what Ploy is and who builds it
- [Changelog](${canonical("/changelog")}): what shipped and when
- [Self-hosting](${DOCS_URL}/self-host.md): run Ploy on your own infrastructure
`;

	return new Response(body, {
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "public, max-age=3600",
		},
	});
}
