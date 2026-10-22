"use client";

import {
	Bot,
	Box,
	Cloud,
	Database,
	GitBranch,
	KeyRound,
	ListTodo,
	Zap,
} from "lucide-react";

import { DocCard } from "@/components/doc-card";

import type { DocCardItem } from "@/components/doc-card";

// Ordered to match the Platform and Products sections in the sidebar
// (content/meta.json), so the two never disagree.
const products: DocCardItem[] = [
	{
		title: "Platform",
		description:
			"Push-to-deploy from GitHub or Ploy Git, preview deployments per branch, ploy.yaml, and environment variables.",
		href: "/platform",
		icon: <Cloud className="size-5" />,
	},
	{
		title: "Workers",
		description:
			"Serverless functions with fast cold starts, plus cron triggers, timers, state, cache, and file storage.",
		href: "/workers",
		icon: <Zap className="size-5" />,
	},
	{
		title: "Databases",
		description:
			"SQLite databases attached to your workers with automatic migrations and Drizzle ORM support.",
		href: "/databases",
		icon: <Database className="size-5" />,
	},
	{
		title: "Queues",
		description:
			"Durable message queues with at-least-once delivery for background processing.",
		href: "/queues",
		icon: <ListTodo className="size-5" />,
	},
	{
		title: "Workflows",
		description:
			"Durable, multi-step processes with persisted steps and automatic retries.",
		href: "/workflows",
		icon: <GitBranch className="size-5" />,
	},
	{
		title: "AI",
		description:
			"Call OpenAI-compatible models from your workers through the built-in AI gateway.",
		href: "/ai",
		icon: <Bot className="size-5" />,
	},
	{
		title: "Authentication",
		description:
			"Managed user auth with email/password, sessions, and React components.",
		href: "/auth",
		icon: <KeyRound className="size-5" />,
	},
	{
		title: "Sandboxes",
		description:
			"Run commands, manage files, and execute code in isolated, long-lived environments.",
		href: "/sandboxes",
		icon: <Box className="size-5" />,
	},
];

export function ProductCards() {
	return (
		<div className="not-prose grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
			{products.map((product) => (
				<DocCard
					key={product.href}
					item={product}
					event="docs_product_card_click"
				/>
			))}
		</div>
	);
}
