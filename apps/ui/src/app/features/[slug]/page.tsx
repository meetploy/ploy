import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";

import { Button } from "@meetploy/storybook";

import {
	AutoDeploysDemo,
	WorkersDemo,
	StaticSitesDemo,
	DatabaseDemo,
	QueuesDemo,
	WorkflowsDemo,
	AIDemo,
	AuthDemo,
} from "./_components/feature-demos";
import { featureData } from "./_data/features";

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
		};
	}

	return {
		title: `${feature.title} | Ploy`,
		description: feature.description,
		openGraph: {
			title: `${feature.title} | Ploy`,
			description: feature.description,
			type: "website",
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
	ai: AIDemo,
	auth: AuthDemo,
};

export default async function FeaturePage({ params }: FeaturePageProps) {
	const { slug } = await params;
	const feature = featureData[slug];

	if (!feature) {
		notFound();
	}

	const DemoComponent = demoComponents[slug];

	return (
		<>
			<Navbar />
			<main className="min-h-screen bg-background pt-24">
				<section className="container mx-auto px-4 py-16">
					<div className="max-w-4xl mx-auto">
						<div className="flex items-center gap-4 mb-6">
							<div className="w-fit rounded-xl border border-border bg-muted p-3">
								{feature.icon}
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

						<div className="flex gap-4 mb-12">
							<Button asChild size="lg">
								<Link href="/signup">
									Get Started
									<ArrowRight className="ml-2 h-4 w-4" />
								</Link>
							</Button>
							<Button asChild variant="outline" size="lg">
								<Link href="/#features">View All Features</Link>
							</Button>
						</div>
					</div>
				</section>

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

				<section className="container mx-auto px-4 py-16 border-t border-border">
					<div className="max-w-4xl mx-auto text-center">
						<h2 className="text-3xl font-bold mb-4 text-foreground">
							Ready to get started?
						</h2>
						<p className="text-lg text-muted-foreground mb-8">
							Deploy your first project in minutes with Ploy.
						</p>
						<div className="flex justify-center gap-4">
							<Button asChild size="lg">
								<Link href="/signup">
									Start for Free
									<ArrowRight className="ml-2 h-4 w-4" />
								</Link>
							</Button>
						</div>
					</div>
				</section>
			</main>
			<Footer />
		</>
	);
}
