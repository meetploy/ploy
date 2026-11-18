import { featureList } from "@/app/features/[slug]/_data/features";
import { alternatives } from "@/lib/alternatives";
import { comparisons } from "@/lib/comparisons";
import { PRICING_PLANS } from "@/lib/pricing";
import { canonical, SITE_DESCRIPTION, SITE_ENTITY, SITE_NAME } from "@/lib/seo";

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
			`- ${plan.name}: ${plan.price.monthly}${plan.price.monthly.startsWith("$") && plan.price.monthly !== "$0" ? "/month" : ""}. ${plan.description}.`,
	).join("\n");

	const link = (label: string, path: string, note: string) =>
		`- [${label}](${canonical(path)}): ${note}`;

	const body = `# ${SITE_NAME}

> ${SITE_DESCRIPTION}

${SITE_ENTITY} It deploys Next.js, Vite, and TanStack Start apps, static sites, and TypeScript workers from git, and it is open source under AGPLv3: the managed cloud at meetploy.com and a self-hosted install run the same code. It does not run arbitrary Docker containers.

## Pricing

${plans}

- [Pricing](${canonical("/pricing.md")}): plans, per-plan limits, and pricing FAQ

## Docs

- [Documentation](${DOCS_URL}): guides and API reference
- [Docs index for agents](${DOCS_URL}/llms.txt): every docs page as markdown
- [Self-hosting guide](${DOCS_URL}/self-host): run Ploy on your own infrastructure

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

## Guides

${posts.map((post) => link(post.title, `/blog/${post.slug}`, post.summary)).join("\n")}

## Optional

- [About](${canonical("/about")}): what Ploy is and who builds it
- [Changelog](${canonical("/changelog")}): what shipped and when
- [Source code](https://github.com/meetploy/ploy): the platform, under AGPLv3
`;

	return new Response(body, {
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "public, max-age=3600",
		},
	});
}
