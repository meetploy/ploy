"use client";

import {
	Bell,
	Bot,
	Box,
	Boxes,
	ChevronDown,
	Clock,
	Database,
	FolderOpen,
	FolderTree,
	Gauge,
	GitBranch,
	KeyRound,
	ListTodo,
	Lock,
	ShieldCheck,
	Zap,
} from "lucide-react";
import { useState } from "react";

import { DocCard } from "@/components/doc-card";

import type { DocCardItem } from "@/components/doc-card";

// Ordered to match the Features section in the sidebar
// (content/features/meta.json), so the two never disagree.
const features: DocCardItem[] = [
	{
		title: "Workers",
		description:
			"Deploy serverless functions with fast cold starts and standard fetch handlers.",
		href: "/features/workers",
		icon: <Zap className="size-5" />,
	},
	{
		title: "Databases",
		description:
			"Attach SQLite databases to your workers, with Drizzle ORM support.",
		href: "/features/db",
		icon: <Database className="size-5" />,
	},
	{
		title: "Queues",
		description:
			"Hand work off to background consumers with message queues built into the runtime.",
		href: "/features/queues",
		icon: <ListTodo className="size-5" />,
	},
	{
		title: "Workflows",
		description:
			"Run durable, multi-step processes with automatic retries and persisted state.",
		href: "/features/workflows",
		icon: <GitBranch className="size-5" />,
	},
	{
		title: "Authentication",
		description:
			"Add managed user auth with email/password, sessions, and React components.",
		href: "/features/auth",
		icon: <KeyRound className="size-5" />,
	},
	{
		title: "AI Integration",
		description:
			"Call OpenAI-compatible models from your workers through the built-in gateway.",
		href: "/features/ai",
		icon: <Bot className="size-5" />,
	},
	{
		title: "Environment Variables",
		description:
			"Configure workers with .env file support and secrets managed from the dashboard.",
		href: "/features/env-vars",
		icon: <Lock className="size-5" />,
	},
	{
		title: "State",
		description:
			"Store durable key-value data with a KV-compatible API, scoped per worker.",
		href: "/features/state",
		icon: <Boxes className="size-5" />,
	},
	{
		title: "Cache",
		description: "Add a Redis-backed ephemeral cache with optional TTL expiry.",
		href: "/features/cache",
		icon: <Gauge className="size-5" />,
	},
	{
		title: "File Storage",
		description: "Store and retrieve files through an S3-compatible API.",
		href: "/features/file-storage",
		icon: <FolderOpen className="size-5" />,
	},
	{
		title: "Sandboxes",
		description:
			"Run commands, manage files, and execute code in isolated, long-lived sandboxes.",
		href: "/features/sandboxes",
		icon: <Box className="size-5" />,
	},
	{
		title: "Cron Triggers",
		description: "Run workers on a recurring schedule using cron expressions.",
		href: "/features/cron",
		icon: <Clock className="size-5" />,
	},
	{
		title: "Timers",
		description:
			"Schedule durable one-shot and recurring timers that fire your worker later.",
		href: "/features/timers",
		icon: <Bell className="size-5" />,
	},
	{
		title: "Skew Protection",
		description:
			"Pin a client's requests to the deployment that served its page, avoiding version-skew errors.",
		href: "/features/skew-protection",
		icon: <ShieldCheck className="size-5" />,
	},
	{
		title: "Monorepos",
		description:
			"Deploy multiple projects from one repository and share local emulator state across them.",
		href: "/features/monorepos",
		icon: <FolderTree className="size-5" />,
	},
];

const INITIAL_COUNT = 6;

export function FeatureCards() {
	const [expanded, setExpanded] = useState(false);

	const visible = expanded ? features : features.slice(0, INITIAL_COUNT);
	const remaining = features.length - INITIAL_COUNT;

	return (
		<div className="not-prose">
			<div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
				{visible.map((feature) => (
					<DocCard
						key={feature.href}
						item={feature}
						event="docs_feature_card_click"
					/>
				))}
			</div>
			{!expanded && (
				<button
					type="button"
					onClick={() => setExpanded(true)}
					className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl border border-fd-border bg-fd-card px-4 py-2.5 text-sm font-medium text-fd-muted-foreground transition-colors duration-200 hover:bg-fd-accent hover:text-fd-foreground"
				>
					Show {remaining} more features
					<ChevronDown className="size-4" />
				</button>
			)}
		</div>
	);
}
