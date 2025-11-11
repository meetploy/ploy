import { HeroCompare } from "@/components/compare/hero-compare";
import { ComparisonVercel } from "@/components/landing/comparison-vercel";
import Footer from "@/components/landing/footer";

export default function CompareVercelPage() {
	return (
		<div className="min-h-screen bg-white text-black dark:bg-black dark:text-white">
			<main>
				<HeroCompare
					content={{
						heading: "Ploy vs Vercel",
						description:
							"A serverless self-hostable deployment platform built on Cloudflare Workers. Get Vercel-like features with zero vendor lock-in.",
						badges: [
							"Open Source",
							"Self-Hosted",
							"Cloudflare Workers",
							"No Lock-in",
						],
						cta: {
							primary: {
								text: "Start for Free",
								href: "/signup",
							},
							secondary: {
								text: "View Documentation",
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
	return {
		title: "Ploy vs Vercel - Feature Comparison | Ploy",
		description:
			"Compare Ploy's open-source, self-hostable deployment platform against Vercel. Built on Cloudflare Workers with zero vendor lock-in. See why developers choose Ploy for full control over their deployments.",
		openGraph: {
			title: "Ploy vs Vercel - Feature Comparison",
			description:
				"Compare Ploy's open-source, self-hostable deployment platform against Vercel. Built on Cloudflare Workers with zero vendor lock-in.",
			type: "website",
		},
		twitter: {
			card: "summary_large_image",
			title: "Ploy vs Vercel - Feature Comparison",
			description:
				"Compare Ploy's open-source, self-hostable deployment platform against Vercel. Built on Cloudflare Workers with zero vendor lock-in.",
		},
	};
}
