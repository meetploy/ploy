import { ArrowRight, Scale } from "lucide-react";
import Link from "next/link";

import CallToAction from "@/components/landing/cta";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { JsonLd } from "@/components/seo/json-ld";
import { comparisons } from "@/lib/comparisons";
import { canonical, SITE_NAME } from "@/lib/seo";

import { Tag } from "@meetploy/storybook";

import type { Metadata } from "next";

const title = "Compare Ploy — the open serverless cloud vs the alternatives";
const description =
	"Side-by-side comparisons of Ploy against Vercel, Netlify, Lovable, Render, Railway, Fly.io, and Cloudflare: what is included, what is an add-on, and what you can run on your own infrastructure.";

export const metadata: Metadata = {
	title: `${title} | ${SITE_NAME}`,
	description,
	alternates: { canonical: canonical("/compare") },
	openGraph: {
		title,
		description,
		type: "website",
		url: canonical("/compare"),
	},
};

export default function CompareIndexPage() {
	return (
		<>
			<JsonLd
				id="ld-compare-index-breadcrumb"
				data={{
					"@context": "https://schema.org",
					"@type": "BreadcrumbList",
					itemListElement: [
						{
							"@type": "ListItem",
							position: 1,
							name: SITE_NAME,
							item: canonical("/"),
						},
						{
							"@type": "ListItem",
							position: 2,
							name: "Compare",
							item: canonical("/compare"),
						},
					],
				}}
			/>
			<JsonLd
				id="ld-compare-index-list"
				data={{
					"@context": "https://schema.org",
					"@type": "ItemList",
					name: "Ploy comparisons",
					numberOfItems: comparisons.length,
					itemListElement: comparisons.map((comparison, index) => ({
						"@type": "ListItem",
						position: index + 1,
						name: `Ploy vs ${comparison.competitor}`,
						url: canonical(`/compare/${comparison.slug}`),
					})),
				}}
			/>
			<Navbar />
			<main className="min-h-screen bg-background pt-24">
				<section className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8">
					<div className="max-w-3xl">
						<Tag className="mb-4" icon={<Scale />}>
							Comparisons
						</Tag>
						<h1 className="mb-6 text-4xl font-bold tracking-tight md:text-5xl">
							Ploy vs the alternatives
						</h1>
						<p className="text-lg leading-relaxed text-muted-foreground">
							Honest, feature-by-feature comparisons based on each
							platform&apos;s public documentation. Ploy is an open-source
							serverless cloud with databases, queues, cron, durable workflows,
							sandboxes, auth, and model access included, and you can run all of
							it yourself.
						</p>
					</div>
				</section>

				<section className="mx-auto max-w-7xl px-4 pb-24 sm:px-6 lg:px-8">
					<div className="grid grid-cols-1 border-l border-t border-border md:grid-cols-3">
						{comparisons.map((comparison) => (
							<Link
								key={comparison.slug}
								prefetch={true}
								href={`/compare/${comparison.slug}`}
								className="group flex h-full flex-col border-b border-r border-border p-8 transition-colors hover:bg-muted/50"
							>
								<p className="mb-6 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
									{comparison.competitorLabel}
								</p>
								<div className="mb-3 flex items-start justify-between gap-2">
									<h2 className="text-xl font-semibold">
										Ploy vs {comparison.competitor}
									</h2>
									<ArrowRight className="mt-1.5 size-4 flex-shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-1" />
								</div>
								<p className="text-sm leading-relaxed text-muted-foreground">
									{comparison.summary}
								</p>
							</Link>
						))}
					</div>
				</section>

				<CallToAction />
			</main>
			<Footer />
		</>
	);
}
