import {
	FEATURES_REVIEWED,
	featureSeo,
} from "@/app/features/[slug]/_data/feature-seo";
import { featureData } from "@/app/features/[slug]/_data/features";
import {
	alternatives,
	ALTERNATIVES_REVIEWED,
	alternativesBySlug,
	platforms,
} from "@/lib/alternatives";
import {
	comparisonBySlug,
	comparisons,
	COMPARISONS_REVIEWED,
} from "@/lib/comparisons";
import {
	getGuide,
	getGuides,
	guideMarkdown,
	isGuideSection,
} from "@/lib/guides";
import {
	absoluteLinks,
	markdownFaq,
	markdownResponse,
	markdownTable,
} from "@/lib/markdown-mirror";
import { canonical, SITE_ENTITY } from "@/lib/seo";

import type { ComparisonValue } from "@/lib/comparisons";

export const dynamic = "force-static";

const DOCS_URL = "https://docs.meetploy.com";

/**
 * Markdown mirrors of the feature, comparison, alternatives, blog, and guide pages, reached
 * as /features/<slug>.md and so on through a rewrite. They are generated from
 * the same data the HTML pages render, so the two cannot drift.
 */
export async function generateStaticParams() {
	const guides = await getGuides();
	return [
		...guides.map(({ section, slug }) => ({ section, slug })),
		...(await publishedPosts()).map(({ slug }) => ({ section: "blog", slug })),
		...Object.keys(featureData).map((slug) => ({ section: "features", slug })),
		...comparisons.map(({ slug }) => ({ section: "compare", slug })),
		...alternatives.map(({ slug }) => ({ section: "alternatives", slug })),
	];
}

function bullets(items: string[]) {
	return items.map((item) => `- ${item}`).join("\n");
}

function featureMarkdown(slug: string) {
	const feature = featureData[slug];
	if (!feature) {
		return null;
	}
	const seo = featureSeo[slug];

	const parts = [
		`# ${feature.title}: ${feature.tagline}`,
		feature.description,
		...(seo ? [`## ${seo.answer.question}`, seo.answer.text] : []),
		"## Key features",
		bullets(
			feature.highlights.map(
				(highlight) => `**${highlight.title}**: ${highlight.description}`,
			),
		),
		...(feature.codeExample
			? [
					`## ${feature.codeExample.title}`,
					feature.codeExample.description,
					`\`\`\`\n${feature.codeExample.code}\n\`\`\``,
				]
			: []),
	];

	if (seo) {
		parts.push(
			"## How it works",
			seo.howItWorks
				.map(
					(step, index) =>
						`${String(index + 1)}. **${step.title}.** ${step.body}`,
				)
				.join("\n"),
		);
		if (seo.limits) {
			parts.push(
				"## Limits and plans",
				markdownTable(seo.limits.columns, seo.limits.rows),
				[seo.limits.note, `Last reviewed ${FEATURES_REVIEWED}.`]
					.filter(Boolean)
					.join(" "),
			);
		}
		parts.push(
			markdownFaq(seo.faq),
			"## Related",
			bullets([
				...seo.docs.map((link) => `[${link.label}](${DOCS_URL}${link.href})`),
				...seo.guides.map((link) => `[${link.label}](${canonical(link.href)})`),
				`[Pricing](${canonical("/pricing")})`,
			]),
		);
	}

	return parts.join("\n\n");
}

function value(input: ComparisonValue) {
	return typeof input === "boolean" ? (input ? "Yes" : "No") : input;
}

function compareMarkdown(slug: string) {
	const comparison = comparisonBySlug[slug];
	if (!comparison) {
		return null;
	}
	const { competitor } = comparison;

	return [
		`# ${comparison.heading}`,
		comparison.description,
		`${competitor} details are taken from its public pricing and documentation pages. Last reviewed ${COMPARISONS_REVIEWED}.`,
		...(comparison.angle
			? [`## ${comparison.angle.title}`, ...comparison.angle.paragraphs]
			: []),
		...comparison.categories.flatMap((category) => [
			`## ${category.category}`,
			markdownTable(
				["", "Ploy", competitor],
				category.rows.map((row) => [
					`${row.title} (${row.description})`,
					value(row.ploy),
					value(row.competitor),
				]),
			),
		]),
		"## Why choose Ploy",
		bullets(
			comparison.reasons.map((reason) => `**${reason.title}**: ${reason.body}`),
		),
		"## Choose Ploy if",
		bullets(comparison.fit.ploy),
		`## Choose ${competitor} if`,
		bullets(comparison.fit.competitor),
		markdownFaq(comparison.faq),
	].join("\n\n");
}

function alternativesMarkdown(slug: string) {
	const entry = alternativesBySlug[slug];
	if (!entry) {
		return null;
	}
	const options = entry.options.map((option) => ({
		...option,
		...platforms[option.platform],
	}));

	return [
		`# ${entry.heading}`,
		entry.intro,
		`Prices and limits are taken from each product's own pricing page. Last reviewed ${ALTERNATIVES_REVIEWED}.`,
		`## What is ${entry.competitor} good at?`,
		bullets(entry.goodAt),
		`## Why do teams look for ${entry.competitor} alternatives?`,
		bullets(
			entry.whyLeave.map((reason) => `**${reason.title}**: ${reason.body}`),
		),
		`## The best ${entry.competitor} alternatives`,
		...options.map((option, index) =>
			[
				`### ${String(index + 1)}. ${option.name} (${option.kind})`,
				`Best for: ${option.bestFor}`,
				`Strengths: ${option.strengths}`,
				`Trade-offs: ${option.tradeoffs}`,
				`Pricing: ${option.pricing}. Source: ${option.sourceUrl}`,
			].join("\n\n"),
		),
		`## ${entry.competitor} alternatives compared`,
		markdownTable(
			["Platform", "Type", "Open source", "Self-host", "Pricing"],
			options.map((option) => [
				option.name,
				option.kind,
				option.openSource,
				option.selfHost,
				option.pricing,
			]),
		),
		"## How to choose",
		markdownTable(
			["If you need", "Choose"],
			entry.howToChoose.map((row) => [row.need, row.pick]),
		),
		"## Where does Ploy fit?",
		`${SITE_ENTITY} ${platforms.ploy.strengths} ${platforms.ploy.tradeoffs}`,
		markdownFaq(entry.faq),
	].join("\n\n");
}

async function publishedPosts() {
	const { allBlogs } = await import("content-collections");
	return allBlogs.filter((post) => !post.draft);
}

async function postText(slug: string) {
	const post = (await publishedPosts()).find((entry) => entry.slug === slug);
	return post
		? absoluteLinks(
				[
					`# ${post.title}`,
					post.summary,
					`Last updated ${post.updated ?? post.date}.`,
					post.content,
				].join("\n\n"),
			)
		: null;
}

async function guideText(section: string, slug: string) {
	if (!isGuideSection(section)) {
		return null;
	}
	const guide = await getGuide(section, slug);
	return guide ? guideMarkdown(guide) : null;
}

const renderers: Record<string, (slug: string) => string | null> = {
	features: featureMarkdown,
	compare: compareMarkdown,
	alternatives: alternativesMarkdown,
};

export async function GET(
	_request: Request,
	{ params }: { params: Promise<{ section: string; slug: string }> },
) {
	const { section, slug } = await params;
	const body =
		section === "blog"
			? await postText(slug)
			: (renderers[section]?.(slug) ?? (await guideText(section, slug)));

	if (!body) {
		return new Response("Not found", { status: 404 });
	}

	return markdownResponse(
		`${body}\n\nCanonical page: ${canonical(`/${section}/${slug}`)}\n`,
		canonical(`/${section}/${slug}`),
	);
}
