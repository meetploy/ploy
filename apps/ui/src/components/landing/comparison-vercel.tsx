"use client";
import { Check, X } from "lucide-react";
import Link from "next/link";

import { AuthLink } from "@/components/shared/auth-link";

import { Button, Tag } from "@meetploy/storybook";

const comparisonData = [
	{
		category: "Deployment & Infrastructure",
		features: [
			{
				title: "Self-hosting option",
				description: "Deploy on your own infrastructure",
				ploy: "Run the full platform yourself",
				vercel: false,
			},
			{
				title: "Open source",
				description: "Full access to source code",
				ploy: "AGPLv3",
				vercel: false,
			},
			{
				title: "Vendor lock-in",
				description: "Freedom to migrate",
				ploy: "Zero lock-in",
				vercel: "Platform dependent",
			},
			{
				title: "Edge runtime",
				description: "Run on the edge for low latency",
				ploy: "Isolate-based edge runtime",
				vercel: "Vercel Edge Runtime",
			},
			{
				title: "Auto preview deployments",
				description: "Preview every branch automatically",
				ploy: true,
				vercel: true,
			},
		],
	},
	{
		category: "Pricing & Cost",
		features: [
			{
				title: "Free self-hosting",
				description: "Host unlimited projects for free",
				ploy: "Forever free",
				vercel: false,
			},
			{
				title: "Transparent pricing",
				description: "No hidden costs or surprise bills",
				ploy: "Clear & predictable",
				vercel: "Complex usage-based",
			},
			{
				title: "Build minutes limit",
				description: "Free tier build time restrictions",
				ploy: "Unlimited (self-hosted)",
				vercel: "6,000 min/month (Hobby)",
			},
			{
				title: "Bandwidth limit",
				description: "Free tier bandwidth restrictions",
				ploy: "Unlimited (self-hosted)",
				vercel: "100 GB/month (Hobby)",
			},
		],
	},
	{
		category: "Features & Flexibility",
		features: [
			{
				title: "GitHub integration",
				description: "Connect and deploy from GitHub",
				ploy: true,
				vercel: true,
			},
			{
				title: "Custom domains",
				description: "Use your own domain names",
				ploy: true,
				vercel: true,
			},
			{
				title: "Environment variables",
				description: "Manage secrets and configuration",
				ploy: true,
				vercel: true,
			},
			{
				title: "Deploy logs",
				description: "Detailed deployment logging",
				ploy: true,
				vercel: true,
			},
			{
				title: "API access",
				description: "Programmatic deployment management",
				ploy: "Full REST API",
				vercel: "REST API",
			},
		],
	},
	{
		category: "Built-in platform services",
		features: [
			{
				title: "Databases",
				description: "SQL storage attached to your project",
				ploy: "SQLite per project, included",
				vercel: "Marketplace add-ons",
			},
			{
				title: "Queues",
				description: "Background jobs and async messaging",
				ploy: "Included",
				vercel: "Vercel Queues (beta)",
			},
			{
				title: "Cron jobs",
				description: "Run code on a schedule",
				ploy: "Included",
				vercel: true,
			},
			{
				title: "Durable workflows",
				description: "Multi-step jobs that survive failures",
				ploy: "Included, retries + resume",
				vercel: "Vercel Workflows",
			},
			{
				title: "Sandboxes",
				description: "Isolated environments for untrusted code",
				ploy: "Included",
				vercel: "Vercel Sandbox",
			},
			{
				title: "AI gateway",
				description: "Model access without provider keys",
				ploy: "Included, OpenAI-compatible",
				vercel: "AI Gateway",
			},
			{
				title: "Authentication",
				description: "User sign-up, sign-in, and sessions",
				ploy: "Included",
				vercel: "Marketplace add-ons",
			},
		],
	},
];

export function ComparisonVercel() {
	const renderFeatureValue = (value: boolean | string) => {
		if (typeof value === "boolean") {
			return value ? (
				<Check className="h-5 w-5 text-green-600 dark:text-green-400" />
			) : (
				<X className="h-5 w-5 text-red-600 dark:text-red-400" />
			);
		}
		return <span className="text-sm font-medium text-foreground">{value}</span>;
	};

	return (
		<section className="w-full py-12 md:py-24 lg:py-32 bg-background">
			<div className="container px-4 md:px-6 max-w-5xl mx-auto">
				<div className="text-center mb-12">
					<Tag className="mb-4">Compare platforms</Tag>
					<h2 className="text-3xl font-bold tracking-tight mb-2 text-foreground">
						Find the perfect fit
					</h2>
					<p className="text-muted-foreground">
						Compare Ploy and Vercel side by side
					</p>
				</div>

				<div className="bg-card rounded-lg border border-border overflow-hidden shadow-sm">
					<div className="grid grid-cols-1 md:grid-cols-3 gap-4 p-4 sm:p-6 bg-muted/50 border-b border-border">
						<div className="hidden md:block" />
						<div className="text-center">
							<div className="border-2 border-primary rounded-lg p-4 bg-background shadow-sm h-full">
								<h3 className="font-bold text-lg mb-1 text-foreground">Ploy</h3>
								<p className="text-sm text-muted-foreground mb-2">
									OPEN SOURCE · BATTERIES INCLUDED
								</p>
								<p className="text-2xl font-bold text-primary">From $0</p>
								<p className="text-xs text-muted-foreground mt-1">
									Self-host free forever
								</p>
							</div>
						</div>
						<div className="text-center">
							<div className="border border-border rounded-lg p-4 bg-background h-full">
								<h3 className="font-bold text-lg mb-1 text-foreground">
									Vercel
								</h3>
								<p className="text-sm text-muted-foreground mb-2">
									PROPRIETARY & HOSTED
								</p>
								<p className="text-2xl font-bold text-foreground">From $0</p>
								<p className="text-xs text-muted-foreground mt-1">
									Hobby plan with limits
								</p>
							</div>
						</div>
					</div>

					{comparisonData.map((category) => (
						<div key={category.category}>
							{category.features.map((feature) => (
								<div
									key={feature.title}
									className="grid grid-cols-3 gap-4 p-6 border-b border-border/50 hover:bg-muted/30 transition-colors"
								>
									<div>
										<h4 className="font-semibold text-foreground mb-1">
											{feature.title}
										</h4>
										<p className="text-sm text-muted-foreground">
											{feature.description}
										</p>
									</div>
									<div className="flex justify-center items-center">
										{renderFeatureValue(feature.ploy)}
									</div>
									<div className="flex justify-center items-center">
										{renderFeatureValue(feature.vercel)}
									</div>
								</div>
							))}
						</div>
					))}
				</div>

				<div className="mt-8 bg-primary/5 dark:bg-primary/10 rounded-lg p-6 border border-primary/20">
					<h3 className="font-bold text-lg mb-3 text-primary">
						Why choose Ploy?
					</h3>
					<div className="grid md:grid-cols-2 gap-4 text-sm">
						<div className="flex items-start gap-2">
							<Check className="h-4 w-4 text-green-600 dark:text-green-400 mt-0.5 flex-shrink-0" />
							<span className="text-foreground">
								<strong>Everything included</strong>: databases, queues, cron,
								workflows, sandboxes, and AI
							</span>
						</div>
						<div className="flex items-start gap-2">
							<Check className="h-4 w-4 text-green-600 dark:text-green-400 mt-0.5 flex-shrink-0" />
							<span className="text-foreground">
								<strong>Fully open source</strong> under AGPLv3
							</span>
						</div>
						<div className="flex items-start gap-2">
							<Check className="h-4 w-4 text-green-600 dark:text-green-400 mt-0.5 flex-shrink-0" />
							<span className="text-foreground">
								<strong>Fully self-hostable</strong> on your infrastructure
							</span>
						</div>
						<div className="flex items-start gap-2">
							<Check className="h-4 w-4 text-green-600 dark:text-green-400 mt-0.5 flex-shrink-0" />
							<span className="text-foreground">
								<strong>No vendor lock-in</strong> - own your deployment
								platform
							</span>
						</div>
					</div>
				</div>

				<div className="text-center mt-8">
					<div className="flex flex-col sm:flex-row gap-4 justify-center">
						<Button size="lg" render={<AuthLink href="/signup" />}>
							Deploy for free
						</Button>
						<Button
							size="lg"
							variant="outline"
							render={<Link prefetch={true} href="/#pricing" />}
						>
							View pricing details
						</Button>
					</div>
					<p className="text-sm text-muted-foreground mt-3">
						No credit card required • Self-host option available • Open source
						under AGPLv3
					</p>
				</div>
			</div>
		</section>
	);
}
