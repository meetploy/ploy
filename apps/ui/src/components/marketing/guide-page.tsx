import Markdown from "markdown-to-jsx";
import Link from "next/link";
import { notFound } from "next/navigation";

import CallToAction from "@/components/landing/cta";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { LinkList } from "@/components/marketing/link-list";
import { JsonLd } from "@/components/seo/json-ld";
import { TrackEvent } from "@/components/shared/track-event";
import { extractFaq } from "@/lib/blog";
import {
	getGuide,
	getGuides,
	GUIDE_SECTIONS,
	guideBody,
	guidePath,
} from "@/lib/guides";
import {
	breadcrumbList,
	canonical,
	faqPage,
	formatReviewDate,
	SITE_NAME,
	SITE_URL,
} from "@/lib/seo";
import { getMarkdownOptions } from "@/lib/utils/markdown";

import type { GuideSection } from "@/lib/guides";
import type { Metadata } from "next";
import type { ComponentProps } from "react";

const blogOptions = getMarkdownOptions();

function GuideLink({ href = "", ...props }: ComponentProps<"a">) {
	const className = "text-foreground underline underline-offset-4";
	return href.startsWith("/") ? (
		<Link href={href} className={className} {...props} />
	) : (
		<a href={href} rel="noopener" className={className} {...props} />
	);
}

function GuideTable(props: ComponentProps<"table">) {
	return (
		<div className="mb-6 overflow-x-auto rounded-lg border border-border">
			<table className="w-full text-left text-sm" {...props} />
		</div>
	);
}

const guideOptions = {
	...blogOptions,
	overrides: {
		...blogOptions.overrides,
		h2: {
			props: {
				className: "mt-14 mb-4 scroll-mt-28 text-2xl font-bold tracking-tight",
			},
		},
		h3: { props: { className: "mt-8 mb-2 scroll-mt-28 font-semibold" } },
		p: { props: { className: "mb-4 leading-relaxed text-muted-foreground" } },
		ul: {
			props: {
				className:
					"mb-4 list-disc space-y-2 pl-5 leading-relaxed text-muted-foreground",
			},
		},
		ol: {
			props: {
				className:
					"mb-4 list-decimal space-y-2 pl-5 leading-relaxed text-muted-foreground",
			},
		},
		li: { props: { className: "" } },
		code: {
			props: {
				className:
					"rounded bg-muted px-1.5 py-0.5 font-mono text-sm text-foreground",
			},
		},
		a: { component: GuideLink },
		table: { component: GuideTable },
		th: {
			props: {
				className:
					"bg-muted/50 px-4 py-3 align-top font-semibold text-foreground",
			},
		},
		td: {
			props: {
				className:
					"border-t border-border/60 px-4 py-3 align-top text-muted-foreground",
			},
		},
	},
};

export async function guideStaticParams(section: GuideSection) {
	return (await getGuides(section)).map(({ slug }) => ({ slug }));
}

export async function guideMetadata(
	section: GuideSection,
	slug: string,
): Promise<Metadata> {
	const guide = await getGuide(section, slug);
	if (!guide) {
		return {
			title: `Not Found | ${SITE_NAME}`,
			robots: { index: false, follow: true },
		};
	}

	const url = canonical(guidePath(guide));
	return {
		title: `${guide.metaTitle} | ${SITE_NAME}`,
		description: guide.description,
		alternates: { canonical: url, types: { "text/markdown": `${url}.md` } },
		openGraph: {
			title: guide.metaTitle,
			description: guide.description,
			type: "article",
			images: ["/opengraph.png?v=1"],
			modifiedTime: guide.updated,
			url,
		},
		twitter: {
			card: "summary_large_image",
			title: guide.metaTitle,
			description: guide.description,
			images: ["/opengraph.png?v=1"],
		},
	};
}

export function guideHubMetadata(section: GuideSection): Metadata {
	const info = GUIDE_SECTIONS[section];
	const url = canonical(`/${section}`);
	return {
		title: `${info.metaTitle} | ${SITE_NAME}`,
		description: info.description,
		alternates: { canonical: url, types: { "text/markdown": `${url}.md` } },
		openGraph: {
			title: info.metaTitle,
			description: info.description,
			type: "website",
			images: ["/opengraph.png?v=1"],
			url,
		},
	};
}

export async function GuidePage({
	section,
	slug,
}: {
	section: GuideSection;
	slug: string;
}) {
	const guide = await getGuide(section, slug);
	if (!guide) {
		notFound();
	}

	const info = GUIDE_SECTIONS[section];
	const path = guidePath(guide);
	const body = guideBody(guide);
	const faq = extractFaq(body);
	const others = (await getGuides()).filter((other) => other !== guide);

	return (
		<>
			<TrackEvent event="guide_viewed" properties={{ section, slug }} />
			<JsonLd
				id="ld-guide-breadcrumb"
				data={breadcrumbList([
					{ name: info.label, path: `/${section}` },
					{ name: guide.label, path },
				])}
			/>
			<JsonLd
				id="ld-guide-article"
				data={{
					"@context": "https://schema.org",
					"@type": "TechArticle",
					headline: guide.title,
					description: guide.description,
					dateModified: guide.updated,
					mainEntityOfPage: canonical(path),
					image: canonical("/opengraph.png"),
					author: { "@type": "Organization", name: SITE_NAME, url: SITE_URL },
					publisher: {
						"@type": "Organization",
						name: SITE_NAME,
						url: SITE_URL,
						logo: { "@type": "ImageObject", url: canonical("/logo.png") },
					},
				}}
			/>
			{faq.length > 0 && <JsonLd id="ld-guide-faq" data={faqPage(faq)} />}
			<Navbar hideSource />
			<main className="min-h-screen bg-background pt-24">
				<article className="mx-auto max-w-3xl px-4 py-16 sm:px-6 lg:px-8">
					<header className="mb-12">
						<p className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
							<Link href={`/${section}`} className="hover:text-foreground">
								{info.label}
							</Link>
						</p>
						<h1 className="mb-6 text-4xl font-bold tracking-tight md:text-5xl">
							{guide.title}
						</h1>
						<p className="text-lg leading-relaxed text-foreground">
							{guide.answer}
						</p>
						<p className="mt-4 text-sm text-muted-foreground">
							Last updated{" "}
							<time dateTime={guide.updated}>
								{formatReviewDate(guide.updated)}
							</time>
							.{" "}
							<a
								href={`${path}.md`}
								className="underline underline-offset-4 hover:text-foreground"
							>
								Read as markdown
							</a>
						</p>
					</header>

					<Markdown options={guideOptions}>{body}</Markdown>

					<section className="mt-16 grid gap-10 border-t border-border pt-12 md:grid-cols-3">
						<LinkList
							title="Docs"
							links={guide.docs.map((link) => ({ ...link, external: true }))}
						/>
						<LinkList title="Related" links={guide.related} />
						<LinkList
							title="More guides"
							links={others
								.filter((other) =>
									guide.related.every((link) => link.href !== guidePath(other)),
								)
								.slice(0, 5)
								.map((other) => ({
									label: other.label,
									href: guidePath(other),
								}))}
						/>
					</section>
				</article>

				<CallToAction />
			</main>
			<Footer hideSource />
		</>
	);
}

export async function GuideHubPage({ section }: { section: GuideSection }) {
	const info = GUIDE_SECTIONS[section];
	const guides = await getGuides(section);

	return (
		<>
			<JsonLd
				id="ld-guides-breadcrumb"
				data={breadcrumbList([{ name: info.label, path: `/${section}` }])}
			/>
			<JsonLd
				id="ld-guides-list"
				data={{
					"@context": "https://schema.org",
					"@type": "ItemList",
					name: info.title,
					numberOfItems: guides.length,
					itemListElement: guides.map((guide, index) => ({
						"@type": "ListItem",
						position: index + 1,
						name: guide.title,
						url: canonical(guidePath(guide)),
					})),
				}}
			/>
			<Navbar hideSource />
			<main className="min-h-screen bg-background pt-24">
				<div className="mx-auto max-w-5xl px-4 py-16 sm:px-6 lg:px-8">
					<header className="mb-12 max-w-3xl">
						<p className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
							{info.label}
						</p>
						<h1 className="mb-6 text-4xl font-bold tracking-tight md:text-5xl">
							{info.title}
						</h1>
						<p className="text-lg leading-relaxed text-muted-foreground">
							{info.intro}
						</p>
					</header>
					<ul className="grid gap-4 md:grid-cols-2">
						{guides.map((guide) => (
							<li key={guide.slug}>
								<Link
									href={guidePath(guide)}
									className="block h-full rounded-lg border border-border p-6 transition-colors hover:bg-muted/50"
								>
									<h2 className="mb-2 font-semibold">{guide.title}</h2>
									<p className="text-sm leading-relaxed text-muted-foreground">
										{guide.description}
									</p>
								</Link>
							</li>
						))}
					</ul>
				</div>

				<CallToAction />
			</main>
			<Footer hideSource />
		</>
	);
}
