"use client";

import {
	ArrowRight,
	Bot,
	Database,
	FileCode,
	GitBranch,
	ListTodo,
	Lock,
	Rocket,
	Workflow,
} from "lucide-react";
import Link from "next/link";

import { GlassContainer, IconContainer } from "@meetploy/storybook";

import type { LucideIcon } from "lucide-react";

export interface Feature {
	slug: string;
	icon: LucideIcon;
	iconColor: string;
	title: string;
	description: string;
}

export const features: Feature[] = [
	{
		slug: "auto-deploys",
		icon: GitBranch,
		iconColor: "text-emerald-500",
		title: "Auto Deploys",
		description:
			"Push to deploy with automatic preview environments for every pull request.",
	},
	{
		slug: "workers",
		icon: Rocket,
		iconColor: "text-orange-500",
		title: "Workers",
		description:
			"Run serverless functions at the edge using Cloudflare Workers runtime.",
	},
	{
		slug: "static-sites",
		icon: FileCode,
		iconColor: "text-blue-500",
		title: "Static Sites",
		description:
			"Deploy static sites and SPAs with instant global distribution and caching.",
	},
	{
		slug: "database",
		icon: Database,
		iconColor: "text-purple-500",
		title: "Database",
		description:
			"Managed SQLite databases with built-in SQL editor and AI-powered queries.",
	},
	{
		slug: "queues",
		icon: ListTodo,
		iconColor: "text-amber-500",
		title: "Queues",
		description:
			"Reliable message queues for background jobs with retry logic and dead letter handling.",
	},
	{
		slug: "workflows",
		icon: Workflow,
		iconColor: "text-pink-500",
		title: "Workflows",
		description:
			"Durable workflow execution with automatic retries and step-by-step tracking.",
	},
	{
		slug: "ai",
		icon: Bot,
		iconColor: "text-cyan-500",
		title: "AI",
		description:
			"Built-in AI capabilities for SQL generation and intelligent automation.",
	},
	{
		slug: "auth",
		icon: Lock,
		iconColor: "text-rose-500",
		title: "Auth",
		description:
			"Managed user authentication with email/password, session tokens, and React components.",
	},
];

export default function Features() {
	return (
		<section
			id="features"
			className="py-24 px-4 sm:px-6 lg:px-8 max-w-7xl mx-auto"
		>
			<div className="text-center mb-16">
				<h2 className="text-4xl md:text-5xl font-bold mb-6 tracking-tight">
					Everything you need to ship fast
				</h2>
				<p className="text-lg text-muted-foreground max-w-2xl mx-auto leading-relaxed">
					From static sites to full-stack apps with databases, queues, and
					background jobs—all on infrastructure you control.
				</p>
			</div>

			<div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
				{features.map((feature) => (
					<FeatureCard
						key={feature.slug}
						slug={feature.slug}
						icon={feature.icon}
						iconColor={feature.iconColor}
						title={feature.title}
						description={feature.description}
					/>
				))}
			</div>
		</section>
	);
}

interface FeatureCardProps {
	slug: string;
	icon: LucideIcon;
	iconColor: string;
	title: string;
	description: string;
}

const FeatureCard = ({
	slug,
	icon: Icon,
	iconColor,
	title,
	description,
}: FeatureCardProps) => {
	return (
		<Link href={`/features/${slug}`} className="block h-full">
			<GlassContainer
				rounded="2xl"
				shadow="lg"
				className="p-6 h-full flex flex-col hover:border-gray-300 dark:hover:border-white/[0.15] group cursor-pointer transition-all duration-300 hover:scale-[1.02] active:scale-[0.98]"
			>
				<IconContainer
					size="lg"
					className="mb-6"
					icon={<Icon className={iconColor} />}
				/>

				<div className="flex items-start justify-between gap-2 mb-3">
					<h3 className="text-xl font-semibold group-hover:text-blue-500 transition-colors">
						{title}
					</h3>
					<ArrowRight className="w-5 h-5 text-muted-foreground group-hover:text-blue-500 group-hover:translate-x-1 transition-all duration-300 flex-shrink-0 mt-0.5" />
				</div>

				<p className="text-sm text-muted-foreground leading-relaxed">
					{description}
				</p>
			</GlassContainer>
		</Link>
	);
};
