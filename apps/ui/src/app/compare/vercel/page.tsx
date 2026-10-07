import { HeroCompare } from "@/components/compare/hero-compare";
import { ComparisonVercel } from "@/components/landing/comparison-vercel";
import Footer from "@/components/landing/footer";
import { JsonLd } from "@/components/seo/json-ld";
import { TrackEvent } from "@/components/shared/track-event";
import { canonical, SITE_DESCRIPTION, SITE_NAME } from "@/lib/seo";

export default function CompareVercelPage() {
	return (
		<div className="min-h-screen bg-background text-foreground">
			<TrackEvent
				event="comparison_viewed"
				properties={{ competitor: "vercel" }}
			/>
			<JsonLd
				id="ld-compare-breadcrumb"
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
							name: "Ploy vs Vercel",
							item: canonical("/compare/vercel"),
						},
					],
				}}
			/>
			<JsonLd
				id="ld-compare-list"
				data={{
					"@context": "https://schema.org",
					"@type": "ItemList",
					name: "Ploy vs Vercel",
					description:
						"Comparison of Ploy, the open serverless cloud, and Vercel.",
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
								name: "Vercel",
								applicationCategory: "DeveloperApplication",
								operatingSystem: "Web",
								url: "https://vercel.com",
								description:
									"Proprietary hosted deployment platform for frontend and request/response applications.",
							},
						},
					],
				}}
			/>
			<main>
				<HeroCompare
					content={{
						heading: "Ploy vs Vercel",
						description:
							"Ploy is an open-source serverless cloud with databases, queues, cron, durable workflows, sandboxes, and model access built in, and you can run all of it on your own infrastructure. Vercel is a proprietary hosting platform for request/response apps. Here is how they compare.",
						badges: [
							"Open source",
							"Self-hostable",
							"Batteries included",
							"No lock-in",
						],
						cta: {
							primary: {
								text: "Deploy for free",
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
				<ComparisonVercel />
			</main>
			<Footer />
		</div>
	);
}

export async function generateMetadata() {
	const description =
		"Compare Ploy and Vercel: Ploy is an open-source serverless cloud with databases, queues, cron, durable workflows, sandboxes, and model access included, self-hostable with no lock-in.";

	return {
		title: "Ploy vs Vercel — open serverless cloud vs managed hosting | Ploy",
		description,
		alternates: { canonical: canonical("/compare/vercel") },
		openGraph: {
			title: "Ploy vs Vercel - Feature Comparison",
			description,
			type: "website",
		},
		twitter: {
			card: "summary_large_image",
			title: "Ploy vs Vercel - Feature Comparison",
			description,
		},
	};
}
