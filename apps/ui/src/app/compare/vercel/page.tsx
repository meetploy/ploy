import { HeroCompare } from "@/components/compare/hero-compare";
import { ComparisonVercel } from "@/components/landing/comparison-vercel";
import Footer from "@/components/landing/footer";
import { JsonLd } from "@/components/seo/json-ld";
import { TrackEvent } from "@/components/shared/track-event";
import { canonical, SITE_NAME } from "@/lib/seo";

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
						"Comparison of Ploy and Vercel for deploying and running AI agents.",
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
								description:
									"Open-source, self-hostable deployment platform for AI agents, with durable workflows, sandboxes, queues, and per-agent state.",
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
							"Vercel is built for request/response apps. Ploy adds the primitives agents need — durable workflows, sandboxes, queues, and per-agent state — and runs on your own infrastructure if you want it to.",
						badges: [
							"Open Source",
							"Self-Hosted",
							"Durable Workflows",
							"No Lock-in",
						],
						cta: {
							primary: {
								text: "Deploy your first agent",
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
		"Compare Ploy and Vercel for agent workloads: durable workflows, sandboxes, queues, and per-agent state — open source and self-hostable, with no lock-in.";

	return {
		title: "Ploy vs Vercel — comparison for agent workloads | Ploy",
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
