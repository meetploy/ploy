import Link from "next/link";

import CallToAction from "@/components/landing/cta";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { PricingPlans } from "@/components/landing/pricing-plans";
import { FactTable } from "@/components/marketing/fact-table";
import { FaqSection } from "@/components/seo/faq-section";
import { JsonLd } from "@/components/seo/json-ld";
import {
	AI_USAGE_TERMS,
	PLAN_LIMIT_COLUMNS,
	PLAN_LIMITS,
	PRICING_PLANS,
	PRICING_REVIEWED,
	pricingFaq,
} from "@/lib/pricing";
import {
	breadcrumbList,
	canonical,
	formatReviewDate,
	SITE_DESCRIPTION,
	SITE_ENTITY,
	SITE_NAME,
} from "@/lib/seo";

import type { Metadata } from "next";

const title = "Ploy pricing: free self-hosting, Pro from $10/month";
const description =
	"Ploy is free to self-host. The managed cloud is $10 per month per organization after a 7-day free trial, with databases, queues, cron, and workflows included.";

export const metadata: Metadata = {
	title: `${title} | ${SITE_NAME}`,
	description,
	alternates: {
		canonical: canonical("/pricing"),
		types: { "text/markdown": canonical("/pricing.md") },
	},
	openGraph: {
		title,
		description,
		type: "website",
		images: ["/opengraph.png?v=1"],
		url: canonical("/pricing"),
	},
};

const pricingGuides = [
	{
		href: "/blog/vercel-pricing-explained",
		label: "Vercel pricing explained",
	},
	{ href: "/blog/is-vercel-free", label: "Is Vercel free?" },
	{
		href: "/blog/railway-pricing-explained",
		label: "Railway pricing explained",
	},
	{
		href: "/blog/netlify-pricing-explained",
		label: "Netlify pricing explained",
	},
];

/** Plans with a fixed numeric price, as schema.org Offers. */
const offers = PRICING_PLANS.flatMap((plan) => {
	const price = plan.price === "Free" ? "0" : plan.price.replace("$", "");
	if (Number.isNaN(Number(price))) {
		return [];
	}
	return [
		{
			"@type": "Offer",
			name: plan.name,
			description: plan.description,
			price,
			priceCurrency: "USD",
			url: canonical("/pricing"),
		},
	];
});

export default function PricingPage() {
	return (
		<>
			<JsonLd
				id="ld-pricing-breadcrumb"
				data={breadcrumbList([{ name: "Pricing", path: "/pricing" }])}
			/>
			<JsonLd
				id="ld-pricing-offers"
				data={{
					"@context": "https://schema.org",
					"@type": "SoftwareApplication",
					name: SITE_NAME,
					applicationCategory: "DeveloperApplication",
					operatingSystem: "Web",
					url: canonical("/"),
					description: SITE_DESCRIPTION,
					offers,
				}}
			/>
			<Navbar />
			<main className="min-h-screen bg-background pt-24">
				<section className="mx-auto max-w-7xl px-4 pt-16 sm:px-6 lg:px-8">
					<div className="max-w-3xl">
						<p className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
							Pricing
						</p>
						<h1 className="mb-6 text-4xl font-bold tracking-tight md:text-5xl">
							Ploy pricing
						</h1>
						<p className="text-lg leading-relaxed text-muted-foreground">
							{SITE_ENTITY} It is free to self-host with no usage limits. The
							managed cloud costs $10 per month per organization on the Pro
							plan, after a 7-day free trial that needs a card. Databases,
							queues, cron, durable workflows, storage, and auth are included on
							every plan.
						</p>
					</div>
				</section>

				<PricingPlans />

				<section className="mx-auto max-w-5xl px-4 py-16 sm:px-6 lg:px-8">
					<h2 className="mb-4 text-2xl font-bold tracking-tight text-foreground">
						What are the limits on each plan?
					</h2>
					<p className="mb-8 max-w-3xl leading-relaxed text-muted-foreground">
						Plans differ mostly in limits. CPU time counts only the time your
						code is running: waiting on a database query, a fetch, or a queue
						send is free. Self-hosted installs have none of these limits.{" "}
						{AI_USAGE_TERMS}
					</p>
					<FactTable
						columns={PLAN_LIMIT_COLUMNS}
						rows={PLAN_LIMITS}
						caption={`Managed cloud limits. Last reviewed ${formatReviewDate(PRICING_REVIEWED)}.`}
					/>
				</section>

				<section className="mx-auto max-w-3xl px-4 pb-16 sm:px-6 lg:px-8">
					<FaqSection
						id="ld-pricing-faq"
						items={pricingFaq}
						title="Pricing questions"
					/>
				</section>

				<section className="mx-auto max-w-3xl px-4 pb-24 sm:px-6 lg:px-8">
					<h2 className="mb-4 text-2xl font-bold tracking-tight text-foreground">
						How does this compare to other platforms?
					</h2>
					<p className="mb-6 leading-relaxed text-muted-foreground">
						Most platforms combine a platform fee, per-seat charges, and metered
						usage. We keep plain-language breakdowns of the common ones, with
						every number linked to its source, and side-by-side{" "}
						<Link href="/compare" className="underline underline-offset-4">
							comparisons
						</Link>{" "}
						for the rest.
					</p>
					<ul className="grid gap-3 sm:grid-cols-2">
						{pricingGuides.map((guide) => (
							<li key={guide.href}>
								<Link
									href={guide.href}
									className="block rounded-lg border border-border p-4 text-sm font-medium transition-colors hover:bg-muted/50"
								>
									{guide.label}
								</Link>
							</li>
						))}
					</ul>
				</section>

				<CallToAction />
			</main>
			<Footer />
		</>
	);
}
