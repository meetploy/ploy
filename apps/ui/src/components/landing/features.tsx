import {
	Bot,
	Database,
	FileCode,
	GitBranch,
	ListTodo,
	Rocket,
	Workflow,
} from "lucide-react";
import Link from "next/link";

import { GlowingEffect } from "./glowing-effect";

import type { ReactNode } from "react";

export interface Feature {
	slug: string;
	icon: ReactNode;
	title: string;
	description: string;
}

export const features: Feature[] = [
	{
		slug: "auto-deploys",
		icon: <GitBranch className="h-8 w-8 text-emerald-500" />,
		title: "Auto Deploys",
		description:
			"Push to deploy with automatic preview environments for every pull request.",
	},
	{
		slug: "workers",
		icon: <Rocket className="h-8 w-8 text-orange-500" />,
		title: "Workers",
		description:
			"Run serverless functions at the edge using Cloudflare Workers runtime.",
	},
	{
		slug: "static-sites",
		icon: <FileCode className="h-8 w-8 text-blue-500" />,
		title: "Static Sites",
		description:
			"Deploy static sites and SPAs with instant global distribution and caching.",
	},
	{
		slug: "database",
		icon: <Database className="h-8 w-8 text-purple-500" />,
		title: "Database",
		description:
			"Managed SQLite databases with built-in SQL editor and AI-powered queries.",
	},
	{
		slug: "queues",
		icon: <ListTodo className="h-8 w-8 text-amber-500" />,
		title: "Queues",
		description:
			"Reliable message queues for background jobs with retry logic and dead letter handling.",
	},
	{
		slug: "workflows",
		icon: <Workflow className="h-8 w-8 text-pink-500" />,
		title: "Workflows",
		description:
			"Durable workflow execution with automatic retries and step-by-step tracking.",
	},
	{
		slug: "ai",
		icon: <Bot className="h-8 w-8 text-cyan-500" />,
		title: "AI",
		description:
			"Built-in AI capabilities for SQL generation and intelligent automation.",
	},
];

export default function Features() {
	return (
		<section
			id="features"
			className="py-20 border-b border-zinc-200 dark:border-zinc-800"
		>
			<div className="container mx-auto px-4">
				<h2 className="text-3xl font-bold tracking-tight mb-4 text-center text-zinc-900 dark:text-white">
					Everything you need to ship fast
				</h2>
				<p className="text-center text-zinc-600 dark:text-zinc-400 mb-12 max-w-2xl mx-auto">
					From static sites to full-stack apps with databases, queues, and
					background jobs—all on infrastructure you control.
				</p>
				<ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
					{features.map((feature) => (
						<GridItem
							key={feature.slug}
							slug={feature.slug}
							icon={feature.icon}
							title={feature.title}
							description={feature.description}
						/>
					))}
				</ul>
			</div>
		</section>
	);
}

interface GridItemProps {
	slug: string;
	icon: ReactNode;
	title: string;
	description: ReactNode;
}

const GridItem = ({ slug, icon, title, description }: GridItemProps) => {
	return (
		<li className="min-h-[14rem] list-none">
			<Link href={`/features/${slug}`} className="block h-full">
				<div className="relative h-full rounded-[1.25rem] border-[0.75px] border-border p-2 md:rounded-[1.5rem] md:p-3 transition-transform hover:scale-[1.02]">
					<GlowingEffect
						spread={40}
						glow={true}
						disabled={false}
						proximity={64}
						inactiveZone={0.01}
						borderWidth={3}
					/>
					<div className="relative flex h-full flex-col justify-between gap-6 overflow-hidden rounded-xl border-[0.75px] bg-background p-6 shadow-sm dark:shadow-[0px_0px_27px_0px_rgba(45,45,45,0.3)] md:p-6">
						<div className="relative flex flex-1 flex-col justify-between gap-3">
							<div className="w-fit rounded-lg border-[0.75px] border-border bg-muted p-2">
								{icon}
							</div>
							<div className="space-y-3">
								<h3 className="pt-0.5 text-xl leading-[1.375rem] font-semibold font-sans tracking-[-0.04em] md:text-2xl md:leading-[1.875rem] text-balance text-foreground">
									{title}
								</h3>
								<p className="[&_b]:md:font-semibold [&_strong]:md:font-semibold font-sans text-sm leading-[1.125rem] md:text-base md:leading-[1.375rem] text-muted-foreground">
									{description}
								</p>
							</div>
						</div>
					</div>
				</div>
			</Link>
		</li>
	);
};
