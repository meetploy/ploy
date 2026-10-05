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
		title: "Push to Deploy",
		description:
			"Every push ships your agent. Every pull request gets a full preview environment to test prompts and tools against.",
	},
	{
		slug: "workflows",
		icon: Workflow,
		iconColor: "text-pink-500",
		title: "Durable Workflows",
		description:
			"Agent runs that survive failure. Each step is durably persisted, and failed steps retry on their own instead of replaying the whole run.",
	},
	{
		slug: "workers",
		icon: Rocket,
		iconColor: "text-orange-500",
		title: "Agent Runtime",
		description:
			"Run agent code close to your users on an isolate-based runtime. Scales to zero between runs, cold starts in milliseconds.",
	},
	{
		slug: "queues",
		icon: ListTodo,
		iconColor: "text-amber-500",
		title: "Queues",
		description:
			"Fan out tool calls and background jobs across workers, with retry policies and dead letter handling built in.",
	},
	{
		slug: "database",
		icon: Database,
		iconColor: "text-purple-500",
		title: "Memory & State",
		description:
			"Give every agent a durable SQLite database for memory and context, with a built-in SQL editor to inspect it.",
	},
	{
		slug: "ai",
		icon: Bot,
		iconColor: "text-cyan-500",
		title: "AI Integration",
		description:
			"Call models straight from your worker with env.AI.run(). Tokens are scoped per deployment, so agents never ship their own provider keys.",
	},
	{
		slug: "static-sites",
		icon: FileCode,
		iconColor: "text-blue-500",
		title: "Agent Frontends",
		description:
			"Ship the chat UI, dashboard, or docs that sit in front of your agent, distributed and cached globally.",
	},
	{
		slug: "auth",
		icon: Lock,
		iconColor: "text-rose-500",
		title: "Auth",
		description:
			"Managed user authentication with sessions and React components, so agents act on behalf of a real signed-in user.",
	},
];

export default function Features() {
	return (
		<section
			id="features"
			className="mx-auto max-w-7xl px-4 py-24 sm:px-6 lg:px-8"
		>
			<div className="mb-16 max-w-3xl">
				<p className="mb-4 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
					Platform
				</p>
				<h2 className="mb-6 text-4xl font-bold tracking-tight md:text-5xl">
					Everything an agent needs to run in production
				</h2>
				<p className="text-lg leading-relaxed text-muted-foreground">
					Agents are not request/response apps. They run long, call tools, hold
					state, and fail halfway through. Ploy ships the primitives for that —
					no glue infrastructure to assemble yourself.
				</p>
			</div>

			<div className="grid grid-cols-1 border-l border-t border-border md:grid-cols-2 lg:grid-cols-4">
				{features.map((feature) => (
					<FeatureCard key={feature.slug} {...feature} />
				))}
			</div>
		</section>
	);
}

const FeatureCard = ({
	slug,
	icon: Icon,
	iconColor,
	title,
	description,
}: Feature) => {
	return (
		<Link
			prefetch={true}
			href={`/features/${slug}`}
			className="group flex h-full flex-col border-b border-r border-border p-8 transition-colors hover:bg-muted/50"
		>
			<Icon className={`mb-6 size-5 ${iconColor}`} />

			<div className="mb-3 flex items-start justify-between gap-2">
				<h3 className="text-xs font-semibold uppercase tracking-widest">
					{title}
				</h3>
				<ArrowRight className="mt-0.5 size-3.5 flex-shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-1" />
			</div>

			<p className="text-sm leading-relaxed text-muted-foreground">
				{description}
			</p>
		</Link>
	);
};
