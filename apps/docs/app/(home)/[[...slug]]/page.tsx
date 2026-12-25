import { findPath } from "fumadocs-core/server";
import { createRelativeLink } from "fumadocs-ui/mdx";
import {
	DocsPage,
	DocsBody,
	DocsDescription,
	DocsTitle,
} from "fumadocs-ui/page";
import { notFound } from "next/navigation";
import posthog from "posthog-js";

import { LLMCopyButton, ViewOptions } from "@/components/ai/page-actions";
import { Feedback } from "@/components/feedback";
import { JsonLd } from "@/components/json-ld";
import { docsBaseUrl, markdownUrlFor } from "@/lib/base-url";
import { source } from "@/lib/source";
import { getMDXComponents } from "@/mdx-components";

import type { Metadata } from "next";

const SITE_URL = "https://meetploy.com";

function canonicalFor(pageUrl: string): string {
	return `${docsBaseUrl}${pageUrl === "/" ? "" : pageUrl}`;
}

/**
 * Name of the docs section a nested page lives in ("Next.js", "Agent SDK"),
 * so pages that share a short title ("Workflows", "Queues") get distinct
 * <title>s. Folder names come from meta.json; sections whose pages are hoisted
 * into the sidebar root (`...workers`) fall back to the section index title.
 */
function sectionTitle(slug: string[], pageUrl: string): string | undefined {
	if (slug.length < 2) {
		return undefined;
	}

	const path = findPath(
		source.pageTree.children,
		(node) => node.type === "page" && node.url === pageUrl,
	);
	const folder = path?.findLast((node) => node.type === "folder");
	if (folder && typeof folder.name === "string") {
		return folder.name;
	}

	return source.getPage(slug.slice(0, 1))?.data.title;
}

export async function generateMetadata({
	params,
}: {
	params: Promise<{ slug?: string[] }>;
}): Promise<Metadata> {
	const { slug = [] } = await params;

	const page = source.getPage(slug);

	if (!page) {
		notFound();
	}

	const canonicalUrl = canonicalFor(page.url);
	const image = ["/docs-og", ...slug, "image.png"].join("/");

	// The root page's frontmatter title composes to a very short <title> via the
	// layout template, so it gets an absolute, keyword-carrying title instead.
	// Other pages can set `seoTitle` in frontmatter when the short sidebar title
	// (plus its section) is too thin for search results. The visible page H1
	// (frontmatter title) is unchanged.
	const isRoot = page.url === "/";
	const section = sectionTitle(slug, page.url);
	const metaTitle = isRoot
		? "Ploy Documentation — Open-Source Serverless Deployment Platform"
		: (page.data.seoTitle ??
			(section && section !== page.data.title
				? `${page.data.title} — ${section}`
				: page.data.title));
	const description = page.data.description;

	return {
		metadataBase: new URL(docsBaseUrl),
		title: isRoot ? { absolute: metaTitle } : metaTitle,
		description,
		alternates: {
			canonical: canonicalUrl,
			types: { "text/markdown": markdownUrlFor(page.url) },
		},
		openGraph: {
			title: metaTitle,
			description,
			url: canonicalUrl,
			images: image,
			type: "article",
			siteName: "Ploy Docs",
		},
		twitter: {
			card: "summary_large_image",
			title: metaTitle,
			description,
			images: image,
		},
	};
}

export default async function Page(props: {
	params: Promise<{ slug?: string[] }>;
}) {
	const params = await props.params;

	const page = source.getPage(params.slug);
	if (!page) {
		notFound();
	}

	const MDXContent = page.data.body;

	const mdUrl = page.url === "/" ? "/llms.mdx/index" : `/llms.mdx${page.url}`;

	// Left undefined when git history isn't available: fumadocs then omits the
	// line entirely, which is better than stamping the epoch (or the build date)
	// on a page that was not edited — "Last updated" must only ever reflect a
	// real content edit.
	const lastModified = page.data.lastModified;
	const lastUpdate = lastModified ? new Date(lastModified) : undefined;

	const techArticleSchema = {
		"@context": "https://schema.org",
		"@type": "TechArticle",
		headline: page.data.title,
		description: page.data.description,
		url: canonicalFor(page.url),
		...(lastUpdate ? { dateModified: lastUpdate.toISOString() } : {}),
		author: {
			"@type": "Organization",
			name: "Ploy",
			url: SITE_URL,
		},
		publisher: {
			"@type": "Organization",
			name: "Ploy",
			url: SITE_URL,
		},
	};

	return (
		<DocsPage
			toc={page.data.toc}
			full={page.data.full}
			tableOfContent={{
				style: "clerk",
			}}
			lastUpdate={lastUpdate}
		>
			<JsonLd data={techArticleSchema} />
			<nav
				aria-label="Page actions"
				className="flex flex-row gap-2 items-center border-b pt-2 pb-6"
			>
				<LLMCopyButton markdownUrl={mdUrl} />
				<ViewOptions
					markdownUrl={mdUrl}
					githubUrl={`https://github.com/meetploy/ploy/blob/main/apps/docs/content/${page.path}`}
				/>
			</nav>
			<DocsTitle>{page.data.title}</DocsTitle>
			<DocsDescription>{page.data.description}</DocsDescription>
			<DocsBody>
				<MDXContent
					components={getMDXComponents({
						// this allows you to link to other pages with relative file paths
						a: createRelativeLink(source, page),
					})}
				/>
			</DocsBody>
			<Feedback
				onRateAction={
					// eslint-disable-next-line @typescript-eslint/require-await
					async (url, feedback) => {
						"use server";

						posthog.capture("on_rate_docs", feedback);
						return {
							githubUrl: `https://github.com/meetploy/ploy/blob/main/apps/docs/content${url}.mdx`,
						};
					}
				}
			/>
		</DocsPage>
	);
}

export function generateStaticParams() {
	return source.generateParams();
}
