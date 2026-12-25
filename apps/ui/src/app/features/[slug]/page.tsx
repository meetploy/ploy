import { ArrowRight, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { FactTable } from "@/components/marketing/fact-table";
import { LinkList } from "@/components/marketing/link-list";
import { FaqSection } from "@/components/seo/faq-section";
import { JsonLd } from "@/components/seo/json-ld";
import { TrackEvent } from "@/components/shared/track-event";
import { alternativesBySlug } from "@/lib/alternatives";
import { comparisonBySlug } from "@/lib/comparisons";
import { getConfig } from "@/lib/config-server";
import {
	breadcrumbList,
	canonical,
	formatReviewDate,
	SITE_NAME,
} from "@/lib/seo";

import { Button } from "@meetploy/storybook";

import {
	AutoDeploysDemo,
	WorkersDemo,
	StaticSitesDemo,
	DatabaseDemo,
	QueuesDemo,
	WorkflowsDemo,
	CronDemo,
	StorageDemo,
	FileStorageDemo,
	SandboxesDemo,
	AIDemo,
	AuthDemo,
	PloyGitDemo,
	SelfHostingDemo,
	SkewProtectionDemo,
	ErrorAlertsDemo,
} from "./_components/feature-demos";
import { FEATURES_REVIEWED, featureSeo } from "./_data/feature-seo";
import { featureData, featureList } from "./_data/features";

import type { Metadata } from "next";

interface FeaturePageProps {
	params: Promise<{ slug: string }>;
}

export async function generateMetadata({
	params,
}: FeaturePageProps): Promise<Metadata> {
	const { slug } = await params;
	const feature = featureData[slug];

	if (!feature) {
		return {
			title: "Feature Not Found | Ploy",
			robots: { index: false, follow: true },
		};
	}

	const seo = featureSeo[slug];

	// Meta descriptions get truncated around 160 characters in the SERP.
	const description =
		seo?.seoDescription ??
		(feature.description.length > 158
			? `${feature.description.slice(0, 155).trimEnd()}...`
			: feature.description);
	const title = seo?.seoTitle ?? `${feature.title} — ${feature.tagline}`;

	return {
		title: `${title} | ${SITE_NAME}`,
		description,
		alternates: {
			canonical: canonical(`/features/${slug}`),
			types: { "text/markdown": canonical(`/features/${slug}.md`) },
		},
		openGraph: {
			title: `${title} | ${SITE_NAME}`,
			description,
			type: "website",
			url: canonical(`/features/${slug}`),
		},
	};
}

export function generateStaticParams() {
	return Object.keys(featureData).map((slug) => ({ slug }));
}

const demoComponents: Record<string, React.ComponentType> = {
	"auto-deploys": AutoDeploysDemo,
	workers: WorkersDemo,
	"static-sites": StaticSitesDemo,
	database: DatabaseDemo,
	queues: QueuesDemo,
	workflows: WorkflowsDemo,
	cron: CronDemo,
	storage: StorageDemo,
	"file-storage": FileStorageDemo,
	sandboxes: SandboxesDemo,
	ai: AIDemo,
	auth: AuthDemo,
	"ploy-git": PloyGitDemo,
	"skew-protection": SkewProtectionDemo,
	"error-alerts": ErrorAlertsDemo,
	"self-hosting": SelfHostingDemo,
};

export default async function FeaturePage({ params }: FeaturePageProps) {
	const { slug } = await params;
	const feature = featureData[slug];

	if (!feature) {
		notFound();
	}

	const seo = featureSeo[slug];
	const DemoComponent = demoComponents[slug];
	const { docsUrl } = getConfig();
	const compareLinks = (seo?.compare ?? []).flatMap((entry) => {
		const comparison = comparisonBySlug[entry];
		return comparison
			? [
					{
						label: `Ploy vs ${comparison.competitor}`,
						href: `/compare/${comparison.slug}`,
					},
				]
			: [];
	});
	const alternativeLinks = (seo?.alternatives ?? []).flatMap((entry) => {
		const alternative = alternativesBySlug[entry];
		return alternative
			? [
					{
						label: `${alternative.competitor} alternatives`,
						href: `/alternatives/${alternative.slug}`,
					},
				]
			: [];
	});
	const docsLinks = (seo?.docs ?? []).map((entry) => ({
		label: entry.label,
		href: `${docsUrl}${entry.href}`,
		external: true,
	}));
	const docsHref = feature.docsPath ? `${docsUrl}${feature.docsPath}` : null;
	const related = featureList
		.filter((entry) => entry.slug !== slug)
		.filter((entry) => entry.category === feature.category)
		.slice(0, 3);
	const Icon = feature.icon;

	return (
		<>
			<TrackEvent event="feature_page_viewed" properties={{ slug }} />
			<JsonLd
				id="ld-breadcrumb"
				data={breadcrumbList([
					{ name: "Features", path: "/features" },
					{ name: feature.title, path: `/features/${slug}` },
				])}
			/>
			<Navbar />
			<main className="min-h-screen bg-background pt-24">
				<section className="container mx-auto px-4 py-16">
					<div className="max-w-4xl mx-auto">
						<div className="flex items-center gap-4 mb-6">
							<div className="w-fit rounded-xl border border-border bg-muted p-3">
								<Icon className={`h-10 w-10 ${feature.color}`} />
							</div>
							<div>
								<h1 className="text-4xl font-bold tracking-tight text-foreground">
									{feature.title}
								</h1>
								<p className="text-lg text-muted-foreground mt-1">
									{feature.tagline}
								</p>
							</div>
						</div>

						<p className="text-xl text-muted-foreground leading-relaxed mb-8">
							{feature.description}
						</p>

						<div className="flex flex-wrap gap-4 mb-12">
							<Button
								size="lg"
								render={<Link prefetch={true} href="/signup" />}
							>
								Get Started
								<ArrowRight className="ml-2 h-4 w-4" />
							</Button>
							{docsHref && (
								<Button
									variant="outline"
									size="lg"
									render={
										<a
											href={docsHref}
											target="_blank"
											rel="noopener noreferrer"
										/>
									}
								>
									Read the docs
									<ArrowUpRight className="ml-2 h-4 w-4" />
								</Button>
							)}
							<Button
								variant="ghost"
								size="lg"
								render={<Link prefetch={true} href="/features" />}
							>
								All features
							</Button>
						</div>
					</div>
				</section>

				{seo && (
					<section className="container mx-auto px-4 pb-16">
						<div className="max-w-4xl mx-auto">
							<h2 className="text-2xl font-bold mb-4 text-foreground">
								{seo.answer.question}
							</h2>
							<p className="text-lg leading-relaxed text-muted-foreground">
								{seo.answer.text}
							</p>
						</div>
					</section>
				)}

				<section className="container mx-auto px-4 pb-16">
					<div className="max-w-6xl mx-auto">
						<h2 className="text-2xl font-bold mb-8 text-foreground">
							{feature.demoTitle}
						</h2>
						{DemoComponent && <DemoComponent />}
					</div>
				</section>

				<section className="container mx-auto px-4 py-16 border-t border-border">
					<div className="max-w-4xl mx-auto">
						<h2 className="text-2xl font-bold mb-8 text-foreground">
							Key Features
						</h2>
						<div className="grid grid-cols-1 md:grid-cols-2 gap-6">
							{feature.highlights.map((highlight, index) => (
								<div
									key={index}
									className="p-6 rounded-xl border border-border bg-card"
								>
									<div className="flex items-center gap-3 mb-3">
										{highlight.icon}
										<h3 className="font-semibold text-foreground">
											{highlight.title}
										</h3>
									</div>
									<p className="text-muted-foreground">
										{highlight.description}
									</p>
								</div>
							))}
						</div>
					</div>
				</section>

				{feature.codeExample && (
					<section className="container mx-auto px-4 py-16 border-t border-border">
						<div className="max-w-4xl mx-auto">
							<h2 className="text-2xl font-bold mb-4 text-foreground">
								{feature.codeExample.title}
							</h2>
							<p className="text-muted-foreground mb-6">
								{feature.codeExample.description}
							</p>
							<div className="rounded-xl border border-border bg-zinc-950 overflow-hidden">
								<div className="flex items-center gap-2 px-4 py-3 border-b border-zinc-800">
									<div className="flex gap-1.5">
										<div className="w-3 h-3 rounded-full bg-red-500" />
										<div className="w-3 h-3 rounded-full bg-yellow-500" />
										<div className="w-3 h-3 rounded-full bg-green-500" />
									</div>
									<span className="text-sm text-zinc-400 ml-2">
										{feature.codeExample.filename}
									</span>
								</div>
								<pre className="p-4 overflow-x-auto">
									<code className="text-sm text-zinc-300 font-mono">
										{feature.codeExample.code}
									</code>
								</pre>
							</div>
						</div>
					</section>
				)}

				{seo && (
					<>
						<section className="container mx-auto px-4 py-16 border-t border-border">
							<div className="max-w-4xl mx-auto">
								<h2 className="text-2xl font-bold mb-8 text-foreground">
									How it works
								</h2>
								<ol className="space-y-6">
									{seo.howItWorks.map((step, index) => (
										<li key={step.title} className="flex gap-4">
											<span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full border border-border text-sm font-semibold text-foreground">
												{index + 1}
											</span>
											<div>
												<h3 className="font-semibold text-foreground">
													{step.title}
												</h3>
												<p className="mt-1 leading-relaxed text-muted-foreground">
													{step.body}
												</p>
											</div>
										</li>
									))}
								</ol>
							</div>
						</section>

						{seo.limits && (
							<section className="container mx-auto px-4 py-16 border-t border-border">
								<div className="max-w-4xl mx-auto">
									<h2 className="text-2xl font-bold mb-8 text-foreground">
										Limits and plans
									</h2>
									<FactTable
										columns={seo.limits.columns}
										rows={seo.limits.rows}
										caption={[
											seo.limits.note,
											`Last reviewed ${formatReviewDate(FEATURES_REVIEWED)}.`,
										]
											.filter(Boolean)
											.join(" ")}
									/>
									<p className="mt-4 text-sm text-muted-foreground">
										See{" "}
										<Link
											href="/pricing"
											className="underline underline-offset-4"
										>
											pricing
										</Link>{" "}
										for what each plan costs.
									</p>
								</div>
							</section>
						)}

						<section className="container mx-auto px-4 py-16 border-t border-border">
							<div className="max-w-4xl mx-auto">
								<FaqSection
									id="ld-feature-faq"
									items={seo.faq}
									title={`${feature.title}: frequently asked questions`}
								/>
							</div>
						</section>

						<section className="container mx-auto px-4 py-16 border-t border-border">
							<div className="max-w-4xl mx-auto grid gap-10 md:grid-cols-3">
								<LinkList title="Guides" links={seo.guides} />
								<LinkList title="Docs" links={docsLinks} />
								<LinkList
									title="Compare"
									links={[...compareLinks, ...alternativeLinks]}
								/>
							</div>
						</section>
					</>
				)}

				{related.length > 0 && (
					<section className="container mx-auto px-4 py-16 border-t border-border">
						<div className="max-w-4xl mx-auto">
							<h2 className="text-2xl font-bold mb-8 text-foreground">
								Works well with
							</h2>
							<div className="grid grid-cols-1 md:grid-cols-3 gap-6">
								{related.map((entry) => {
									const RelatedIcon = entry.icon;
									return (
										<Link
											key={entry.slug}
											prefetch={true}
											href={`/features/${entry.slug}`}
											className="group p-6 rounded-xl border border-border bg-card transition-colors hover:bg-muted/50"
										>
											<RelatedIcon className={`mb-4 h-5 w-5 ${entry.color}`} />
											<h3 className="font-semibold text-foreground mb-2 flex items-center gap-2">
												{entry.title}
												<ArrowRight className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-1" />
											</h3>
											<p className="text-sm text-muted-foreground">
												{entry.tagline}
											</p>
										</Link>
									);
								})}
							</div>
						</div>
					</section>
				)}

				<section className="container mx-auto px-4 py-16 border-t border-border">
					<div className="max-w-4xl mx-auto text-center">
						<h2 className="text-3xl font-bold mb-4 text-foreground">
							Ready to get started?
						</h2>
						<p className="text-lg text-muted-foreground mb-8">
							Deploy your first project in minutes with Ploy.
						</p>
						<div className="flex justify-center gap-4">
							<Button
								size="lg"
								render={<Link prefetch={true} href="/signup" />}
							>
								Start 7-day trial
								<ArrowRight className="ml-2 h-4 w-4" />
							</Button>
						</div>
					</div>
				</section>
			</main>
			<Footer />
		</>
	);
}
