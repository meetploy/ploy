import { ArrowRight } from "lucide-react";
import Link from "next/link";

import CallToAction from "@/components/landing/cta";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { JsonLd } from "@/components/seo/json-ld";
import { canonical, SITE_NAME } from "@/lib/seo";

import { featureCategories, featureList } from "./[slug]/_data/features";

import type { Metadata } from "next";

const title = "Features — everything included in the open serverless cloud";
const description =
	"Push to deploy from GitHub or Ploy Git, serverless workers, SQLite databases, queues, durable workflows, cron, state, file storage, sandboxes, an AI gateway, and auth. Open source and self-hostable.";

export const metadata: Metadata = {
	title: `${title} | ${SITE_NAME}`,
	description,
	alternates: { canonical: canonical("/features") },
	openGraph: {
		title: `Ploy features`,
		description,
		type: "website",
		url: canonical("/features"),
	},
};

export default function FeaturesIndexPage() {
	return (
		<>
			<JsonLd
				id="ld-features-breadcrumb"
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
							name: "Features",
							item: canonical("/features"),
						},
					],
				}}
			/>
			<JsonLd
				id="ld-features-list"
				data={{
					"@context": "https://schema.org",
					"@type": "ItemList",
					name: "Ploy features",
					numberOfItems: featureList.length,
					itemListElement: featureList.map((feature, index) => ({
						"@type": "ListItem",
						position: index + 1,
						name: feature.title,
						url: canonical(`/features/${feature.slug}`),
					})),
				}}
			/>
			<Navbar />
			<main className="min-h-screen bg-background pt-24">
				<section className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8">
					<div className="max-w-3xl">
						<p className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
							Features
						</p>
						<h1 className="mb-6 text-4xl font-bold tracking-tight md:text-5xl">
							Everything an app needs, included
						</h1>
						<p className="text-lg leading-relaxed text-muted-foreground">
							Deploy from git and get a serverless runtime with databases,
							queues, workflows, schedules, storage, sandboxes, model access,
							and auth attached by a line of ploy.yaml. All of it is open
							source, and all of it runs on your own infrastructure if you want
							it to.
						</p>
					</div>
				</section>

				{featureCategories.map((category) => {
					const entries = featureList.filter(
						(feature) => feature.category === category.id,
					);
					if (entries.length === 0) {
						return null;
					}
					return (
						<section
							key={category.id}
							className="mx-auto max-w-7xl px-4 pb-16 sm:px-6 lg:px-8"
						>
							<h2 className="mb-6 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
								{category.title}
							</h2>
							<div className="grid grid-cols-1 border-l border-t border-border md:grid-cols-2 lg:grid-cols-3">
								{entries.map((feature) => {
									const Icon = feature.icon;
									return (
										<Link
											key={feature.slug}
											prefetch={true}
											href={`/features/${feature.slug}`}
											className="group flex h-full flex-col border-b border-r border-border p-8 transition-colors hover:bg-muted/50"
										>
											<Icon className={`mb-6 size-5 ${feature.color}`} />
											<div className="mb-1 flex items-start justify-between gap-2">
												<h3 className="text-base font-semibold">
													{feature.title}
												</h3>
												<ArrowRight className="mt-1 size-3.5 flex-shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-1" />
											</div>
											<p className="mb-3 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
												{feature.tagline}
											</p>
											<p className="text-sm leading-relaxed text-muted-foreground">
												{feature.summary}
											</p>
										</Link>
									);
								})}
							</div>
						</section>
					);
				})}

				<CallToAction />
			</main>
			<Footer />
		</>
	);
}
