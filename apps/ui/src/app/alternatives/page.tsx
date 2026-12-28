import { ArrowRight } from "lucide-react";
import Link from "next/link";

import CallToAction from "@/components/landing/cta";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { JsonLd } from "@/components/seo/json-ld";
import { alternatives } from "@/lib/alternatives";
import { breadcrumbList, canonical, SITE_ENTITY, SITE_NAME } from "@/lib/seo";

import type { Metadata } from "next";

const title = "Alternatives to Vercel, Netlify, Heroku, and Supabase";
const description = `Honest lists of alternatives to ${alternatives
	.map((entry) => entry.competitor)
	.join(
		", ",
	)}: real options with current pricing, self-hosting, and who each one suits.`;

export const metadata: Metadata = {
	title: `${title} | ${SITE_NAME}`,
	description,
	alternates: { canonical: canonical("/alternatives") },
	openGraph: {
		title,
		description,
		type: "website",
		images: ["/opengraph.png?v=1"],
		url: canonical("/alternatives"),
	},
};

export default function AlternativesIndexPage() {
	return (
		<>
			<JsonLd
				id="ld-alternatives-index-breadcrumb"
				data={breadcrumbList([{ name: "Alternatives", path: "/alternatives" }])}
			/>
			<JsonLd
				id="ld-alternatives-index-list"
				data={{
					"@context": "https://schema.org",
					"@type": "ItemList",
					name: "Alternatives guides",
					numberOfItems: alternatives.length,
					itemListElement: alternatives.map((entry, index) => ({
						"@type": "ListItem",
						position: index + 1,
						name: `${entry.competitor} alternatives`,
						url: canonical(`/alternatives/${entry.slug}`),
					})),
				}}
			/>
			<Navbar />
			<main className="min-h-screen bg-background pt-24">
				<section className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8">
					<div className="max-w-3xl">
						<p className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
							Alternatives
						</p>
						<h1 className="mb-6 text-4xl font-bold tracking-tight md:text-5xl">
							Alternatives, compared honestly
						</h1>
						<p className="text-lg leading-relaxed text-muted-foreground">
							Each page lists the real options for someone leaving a platform:
							what the platform is good at, why teams move, and five to eight
							alternatives with current pricing and trade-offs. {SITE_ENTITY} It
							appears on every list, placed where it actually fits, next to the
							products that fit better for other needs. For a one-to-one view,
							see the{" "}
							<Link href="/compare" className="underline underline-offset-4">
								comparisons
							</Link>
							.
						</p>
					</div>
				</section>

				<section className="mx-auto max-w-7xl px-4 pb-24 sm:px-6 lg:px-8">
					<div className="grid grid-cols-1 border-l border-t border-border md:grid-cols-3">
						{alternatives.map((entry) => (
							<Link
								key={entry.slug}
								prefetch={true}
								href={`/alternatives/${entry.slug}`}
								className="group flex h-full flex-col border-b border-r border-border p-8 transition-colors hover:bg-muted/50"
							>
								<p className="mb-6 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
									{entry.options.length} options
								</p>
								<div className="mb-3 flex items-start justify-between gap-2">
									<h2 className="text-xl font-semibold">{entry.heading}</h2>
									<ArrowRight className="mt-1.5 size-4 flex-shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-1" />
								</div>
								<p className="text-sm leading-relaxed text-muted-foreground">
									{entry.summary}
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
