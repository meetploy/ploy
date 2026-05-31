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
import { source } from "@/lib/source";
import { getMDXComponents } from "@/mdx-components";

import type { Metadata } from "next";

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

	const image = ["/docs-og", ...slug, "image.png"].join("/");

	return {
		metadataBase: new URL(process.env.DOCS_URL ?? "https://docs.meetploy.com"),
		// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
		title: page.data.title,
		// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
		description: page.data.description,
		openGraph: {
			images: image,
		},
		twitter: {
			card: "summary_large_image",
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

	// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
	const MDXContent = page.data.body;

	const mdUrl = page.url === "/" ? "/llms.mdx/index" : `/llms.mdx${page.url}`;

	return (
		<DocsPage
			// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
			toc={page.data.toc}
			// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
			full={page.data.full}
			tableOfContent={{
				style: "clerk",
			}}
			// eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access
			lastUpdate={new Date(page.data.lastModified ?? 0)}
		>
			<nav
				aria-label="Page actions"
				className="flex flex-row gap-2 items-center border-b pt-2 pb-6"
			>
				<LLMCopyButton markdownUrl={mdUrl} />
				<ViewOptions
					markdownUrl={mdUrl}
					githubUrl={`https://github.com/theopenco/llmgateway/blob/main/apps/docs/content/${String(page.path)}`}
				/>
			</nav>
			{/* eslint-disable-next-line @typescript-eslint/no-unsafe-member-access */}
			<DocsTitle>{page.data.title}</DocsTitle>
			{/* eslint-disable-next-line @typescript-eslint/no-unsafe-member-access */}
			<DocsDescription>{page.data.description}</DocsDescription>
			<DocsBody>
				<MDXContent
					components={getMDXComponents({
						// this allows you to link to other pages with relative file paths
						// eslint-disable-next-line @typescript-eslint/no-unsafe-argument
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
							githubUrl: `https://github.com/theopenco/llmgateway/blob/main/apps/docs/content${url}.mdx`,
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
