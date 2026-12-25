import { notFound } from "next/navigation";

import { ComparisonTable } from "@/components/compare/comparison-table";
import { HeroCompare } from "@/components/compare/hero-compare";
import Footer from "@/components/landing/footer";
import { JsonLd } from "@/components/seo/json-ld";
import { TrackEvent } from "@/components/shared/track-event";
import { alternativesBySlug } from "@/lib/alternatives";
import {
	comparisonBySlug,
	comparisons,
	COMPARISONS_REVIEWED,
} from "@/lib/comparisons";
import {
	breadcrumbList,
	canonical,
	faqPage,
	SITE_DESCRIPTION,
	SITE_NAME,
} from "@/lib/seo";

import type { Metadata } from "next";

interface ComparePageProps {
	params: Promise<{ slug: string }>;
}

export function generateStaticParams() {
	return comparisons.map((comparison) => ({ slug: comparison.slug }));
}

export async function generateMetadata({
	params,
}: ComparePageProps): Promise<Metadata> {
	const { slug } = await params;
	const comparison = comparisonBySlug[slug];

	if (!comparison) {
		return {
			title: "Comparison Not Found | Ploy",
			robots: { index: false, follow: true },
		};
	}

	const title = `${comparison.metaTitle} | ${SITE_NAME}`;
	const ogTitle = `Ploy vs ${comparison.competitor}: feature comparison`;

	return {
		title,
		description: comparison.metaDescription,
		alternates: {
			canonical: canonical(`/compare/${slug}`),
			types: { "text/markdown": canonical(`/compare/${slug}.md`) },
		},
		openGraph: {
			title: ogTitle,
			description: comparison.metaDescription,
			type: "website",
			url: canonical(`/compare/${slug}`),
		},
		twitter: {
			card: "summary_large_image",
			title: ogTitle,
			description: comparison.metaDescription,
		},
	};
}

export default async function ComparePage({ params }: ComparePageProps) {
	const { slug } = await params;
	const comparison = comparisonBySlug[slug];

	if (!comparison) {
		notFound();
	}

	const name = `Ploy vs ${comparison.competitor}`;

	return (
		<div className="min-h-screen bg-background text-foreground">
			<TrackEvent event="comparison_viewed" properties={{ competitor: slug }} />
			<JsonLd
				id="ld-compare-breadcrumb"
				data={breadcrumbList([
					{ name: "Compare", path: "/compare" },
					{ name, path: `/compare/${slug}` },
				])}
			/>
			<JsonLd
				id="ld-compare-list"
				data={{
					"@context": "https://schema.org",
					"@type": "ItemList",
					name,
					dateModified: COMPARISONS_REVIEWED,
					description: `Comparison of Ploy, the open serverless cloud, and ${comparison.competitor}.`,
					itemListElement: [
						{
							"@type": "ListItem",
							position: 1,
							item: {
								"@type": "SoftwareApplication",
								name: "Ploy",
								applicationCategory: "DeveloperApplication",
								operatingSystem: "Web",
								url: canonical("/"),
								description: SITE_DESCRIPTION,
							},
						},
						{
							"@type": "ListItem",
							position: 2,
							item: {
								"@type": "SoftwareApplication",
								name: comparison.competitor,
								applicationCategory: "DeveloperApplication",
								operatingSystem: "Web",
								url: comparison.competitorUrl,
								description: comparison.competitorDescription,
							},
						},
					],
				}}
			/>
			{comparison.faq.length > 0 && (
				<JsonLd id="ld-compare-faq" data={faqPage(comparison.faq)} />
			)}
			<main>
				<HeroCompare
					content={{
						heading: comparison.heading,
						description: comparison.description,
						badges: comparison.badges,
						cta: {
							primary: {
								text: "Start 7-day trial",
								href: "/signup",
							},
							secondary: {
								text: "Read the docs",
								href: "https://docs.meetploy.com",
								external: true,
							},
						},
					}}
				/>
				<ComparisonTable
					comparison={comparison}
					reviewed={COMPARISONS_REVIEWED}
					alternativesHref={
						alternativesBySlug[slug] ? `/alternatives/${slug}` : undefined
					}
				/>
			</main>
			<Footer />
		</div>
	);
}
