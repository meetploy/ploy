import { HeroCompare } from "@/components/compare/hero-compare";
import { ComparisonVercel } from "@/components/landing/comparison-vercel";
import Footer from "@/components/landing/footer";
import { canonical } from "@/lib/seo";

export default function CompareVercelPage() {
	return (
		<div className="min-h-screen bg-background text-foreground">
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
