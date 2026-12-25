import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import { featureData } from "@/app/features/[slug]/_data/features";
import CallToAction from "@/components/landing/cta";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { FactTable } from "@/components/marketing/fact-table";
import { LinkList } from "@/components/marketing/link-list";
import { FaqSection } from "@/components/seo/faq-section";
import { JsonLd } from "@/components/seo/json-ld";
import { TrackEvent } from "@/components/shared/track-event";
import {
	alternatives,
	ALTERNATIVES_REVIEWED,
	alternativesBySlug,
	platforms,
} from "@/lib/alternatives";
import { comparisonBySlug } from "@/lib/comparisons";
import {
	breadcrumbList,
	canonical,
	formatReviewDate,
	SITE_ENTITY,
	SITE_NAME,
} from "@/lib/seo";

import type { Metadata } from "next";

interface AlternativesPageProps {
	params: Promise<{ slug: string }>;
}

export function generateStaticParams() {
	return alternatives.map((entry) => ({ slug: entry.slug }));
}

export async function generateMetadata({
	params,
}: AlternativesPageProps): Promise<Metadata> {
	const { slug } = await params;
	const entry = alternativesBySlug[slug];

	if (!entry) {
		return {
			title: `Alternatives Not Found | ${SITE_NAME}`,
			robots: { index: false, follow: true },
		};
	}

	return {
		title: `${entry.metaTitle} | ${SITE_NAME}`,
		description: entry.metaDescription,
		alternates: {
			canonical: canonical(`/alternatives/${slug}`),
			types: { "text/markdown": canonical(`/alternatives/${slug}.md`) },
		},
		openGraph: {
			title: entry.metaTitle,
			description: entry.metaDescription,
			type: "article",
			images: ["/opengraph.png?v=1"],
			modifiedTime: ALTERNATIVES_REVIEWED,
			url: canonical(`/alternatives/${slug}`),
		},
		twitter: {
			card: "summary_large_image",
			title: entry.metaTitle,
			description: entry.metaDescription,
			images: ["/opengraph.png?v=1"],
		},
	};
}

export default async function AlternativesPage({
	params,
}: AlternativesPageProps) {
	const { slug } = await params;
	const entry = alternativesBySlug[slug];

	if (!entry) {
		notFound();
	}

	const path = `/alternatives/${slug}`;
	const reviewed = formatReviewDate(ALTERNATIVES_REVIEWED);
	const options = entry.options.map((option) => ({
		...option,
		...platforms[option.platform],
	}));
	const reference = Object.values(platforms).find(
		(platform) => platform.name === entry.competitor,
	);
	const featureLinks = entry.features.flatMap((feature) => {
		const info = featureData[feature];
		return info ? [{ label: info.title, href: `/features/${info.slug}` }] : [];
	});
	const otherPages = alternatives
		.filter((other) => other.slug !== slug)
		.map((other) => ({
			label: `${other.competitor} alternatives`,
			href: `/alternatives/${other.slug}`,
		}));
	const compareLinks = [
		...(entry.compare && comparisonBySlug[entry.compare]
			? [
					{
						label: `Ploy vs ${entry.competitor}`,
						href: `/compare/${entry.compare}`,
					},
				]
			: []),
		{ label: "Ploy pricing", href: "/pricing" },
		{ label: "All comparisons", href: "/compare" },
	];

	return (
		<>
			<TrackEvent
				event="alternatives_viewed"
				properties={{ competitor: slug }}
			/>
			<JsonLd
				id="ld-alternatives-breadcrumb"
				data={breadcrumbList([
					{ name: "Alternatives", path: "/alternatives" },
					{ name: entry.heading, path },
				])}
			/>
			<JsonLd
				id="ld-alternatives-list"
				data={{
					"@context": "https://schema.org",
					"@type": "ItemList",
					name: `${entry.competitor} alternatives`,
					description: entry.metaDescription,
					dateModified: ALTERNATIVES_REVIEWED,
					numberOfItems: options.length,
					itemListElement: options.map((option, index) => ({
						"@type": "ListItem",
						position: index + 1,
						item: {
							"@type": "SoftwareApplication",
							name: option.name,
							applicationCategory: "DeveloperApplication",
							operatingSystem: "Web",
							url: option.url,
							description: option.strengths,
						},
					})),
				}}
			/>
			<Navbar />
			<main className="min-h-screen bg-background pt-24">
				<article className="mx-auto max-w-4xl px-4 py-16 sm:px-6 lg:px-8">
					<header className="mb-16">
						<p className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
							Alternatives
						</p>
						<h1 className="mb-6 text-4xl font-bold tracking-tight md:text-5xl">
							{entry.heading}
						</h1>
						<p className="text-lg leading-relaxed text-muted-foreground">
							{entry.intro}
						</p>
						<p className="mt-4 text-sm text-muted-foreground">
							Prices and limits are taken from each product&apos;s own pricing
							page. Last reviewed{" "}
							<time dateTime={ALTERNATIVES_REVIEWED}>{reviewed}</time>.
						</p>
					</header>

					<section className="mb-16">
						<h2 className="mb-6 text-2xl font-bold tracking-tight">
							What is {entry.competitor} good at?
						</h2>
						<ul className="list-disc space-y-2 pl-5 leading-relaxed text-muted-foreground">
							{entry.goodAt.map((item) => (
								<li key={item}>{item}</li>
							))}
						</ul>
					</section>

					<section className="mb-16">
						<h2 className="mb-6 text-2xl font-bold tracking-tight">
							Why do teams look for {entry.competitor} alternatives?
						</h2>
						<div className="grid gap-4 md:grid-cols-2">
							{entry.whyLeave.map((reason) => (
								<div
									key={reason.title}
									className="rounded-lg border border-border p-6"
								>
									<h3 className="mb-2 font-semibold">{reason.title}</h3>
									<p className="text-sm leading-relaxed text-muted-foreground">
										{reason.body}
									</p>
								</div>
							))}
						</div>
					</section>

					<section className="mb-16">
						<h2 className="mb-8 text-2xl font-bold tracking-tight">
							The best {entry.competitor} alternatives
						</h2>
						<ol className="space-y-10">
							{options.map((option, index) => {
								const comparison = comparisonBySlug[option.id];
								return (
									<li key={option.id} className="border-t border-border pt-8">
										<p className="mb-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
											{option.kind}
										</p>
										<h3 className="mb-3 text-xl font-semibold">
											{index + 1}. {option.name}
										</h3>
										<p className="mb-4 leading-relaxed">
											<strong>Best for:</strong> {option.bestFor}
										</p>
										<dl className="space-y-3 text-sm leading-relaxed text-muted-foreground">
											<div>
												<dt className="inline font-semibold text-foreground">
													Strengths:{" "}
												</dt>
												<dd className="inline">{option.strengths}</dd>
											</div>
											<div>
												<dt className="inline font-semibold text-foreground">
													Trade-offs:{" "}
												</dt>
												<dd className="inline">{option.tradeoffs}</dd>
											</div>
											<div>
												<dt className="inline font-semibold text-foreground">
													Pricing:{" "}
												</dt>
												<dd className="inline">{option.pricing}.</dd>
											</div>
										</dl>
										<div className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-sm font-medium">
											{option.id === "ploy" ? (
												<>
													<Link
														href="/pricing"
														className="underline underline-offset-4"
													>
														Ploy pricing
													</Link>
													<Link
														href="/features"
														className="underline underline-offset-4"
													>
														All Ploy features
													</Link>
												</>
											) : (
												<a
													href={option.sourceUrl}
													target="_blank"
													rel="noopener noreferrer nofollow"
													className="inline-flex items-center gap-1 underline underline-offset-4"
												>
													{option.name} pricing
													<ArrowUpRight className="h-3.5 w-3.5" />
												</a>
											)}
											{comparison && (
												<Link
													href={`/compare/${comparison.slug}`}
													className="underline underline-offset-4"
												>
													Ploy vs {comparison.competitor}
												</Link>
											)}
										</div>
									</li>
								);
							})}
						</ol>
					</section>

					<section className="mb-16">
						<h2 className="mb-6 text-2xl font-bold tracking-tight">
							{entry.competitor} alternatives compared
						</h2>
						<FactTable
							columns={[
								"Platform",
								"Type",
								"Open source",
								"Self-host",
								"Pricing",
							]}
							rows={[
								...options.map((option) => [
									option.name,
									option.kind,
									option.openSource,
									option.selfHost,
									option.pricing,
								]),
								...(reference
									? [
											[
												`${reference.name} (for reference)`,
												reference.kind,
												reference.openSource,
												reference.selfHost,
												reference.pricing,
											],
										]
									: []),
							]}
							caption={`Published prices in USD. Last reviewed ${reviewed}.`}
						/>
					</section>

					<section className="mb-16">
						<h2 className="mb-6 text-2xl font-bold tracking-tight">
							How do I choose a {entry.competitor} alternative?
						</h2>
						<FactTable
							columns={["If you need", "Choose"]}
							rows={entry.howToChoose.map((row) => [row.need, row.pick])}
						/>
					</section>

					<section className="mb-16">
						<h2 className="mb-4 text-2xl font-bold tracking-tight">
							Where does Ploy fit?
						</h2>
						<p className="leading-relaxed text-muted-foreground">
							{SITE_ENTITY} {platforms.ploy.strengths}{" "}
							{platforms.ploy.tradeoffs}
						</p>
					</section>

					<section className="mb-16">
						<FaqSection id="ld-alternatives-faq" items={entry.faq} />
					</section>

					<section className="grid gap-10 border-t border-border pt-12 md:grid-cols-3">
						<LinkList title="Ploy features" links={featureLinks} />
						<LinkList title="Compare" links={compareLinks} />
						<LinkList title="More alternatives" links={otherPages} />
					</section>
				</article>

				<CallToAction />
			</main>
			<Footer />
		</>
	);
}
