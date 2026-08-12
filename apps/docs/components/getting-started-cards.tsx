"use client";

import { Boxes, Rocket, Server, Settings, Terminal, Zap } from "lucide-react";

import { DocCard } from "@/components/doc-card";

import type { DocCardItem } from "@/components/doc-card";

const paths: DocCardItem[] = [
	{
		title: "CLI",
		description:
			"Develop locally with ploy dev, generate types, and build your project.",
		href: "/cli",
		icon: <Terminal className="size-5" />,
	},
	{
		title: "Ploy Start",
		description:
			"Build type-safe workers with Zod validation, Drizzle ORM, and generated OpenAPI docs.",
		href: "/start",
		icon: <Rocket className="size-5" />,
	},
	{
		title: "Next.js",
		description:
			"Use databases, queues, and workflows from Next.js server components and actions.",
		href: "/nextjs",
		icon: <Boxes className="size-5" />,
	},
	{
		title: "Vite",
		description:
			"Deploy Vite apps, including TanStack Start, with the ploy() plugin.",
		href: "/vite",
		icon: <Zap className="size-5" />,
	},
	{
		title: "Configuration",
		description:
			"Every ploy.yaml option: build settings, bindings, environments, and routes.",
		href: "/configuration",
		icon: <Settings className="size-5" />,
	},
	{
		title: "Self-Host",
		description:
			"Run the whole platform on your own infrastructure with Docker.",
		href: "/self-host",
		icon: <Server className="size-5" />,
	},
];

export function GettingStartedCards() {
	return (
		<div className="not-prose grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
			{paths.map((path) => (
				<DocCard
					key={path.href}
					item={path}
					event="docs_getting_started_card_click"
				/>
			))}
		</div>
	);
}
