"use client";
import { Bot, FileText, ScrollText, Sparkles, Wand2 } from "lucide-react";

import { DocCard } from "@/components/doc-card";

import type { DocCardItem } from "@/components/doc-card";

const tools: DocCardItem[] = [
	{
		title: "Agent Setup",
		description:
			"One copy-paste prompt that onboards your coding agent to Ploy: skills, CLI, and a platform summary.",
		href: "/agent-setup",
		icon: <Wand2 className="size-5" />,
	},
	{
		title: "llms.txt",
		description:
			"Machine-readable index of every documentation page, for LLM consumption.",
		href: "/llms.txt",
		icon: <FileText className="size-5" />,
	},
	{
		title: "llms-full.txt",
		description:
			"The complete documentation in a single file for full-context ingestion.",
		href: "/llms-full.txt",
		icon: <ScrollText className="size-5" />,
	},
	{
		title: "AI Skills",
		description:
			"Packaged instructions that teach AI coding agents how to build Ploy applications.",
		href: "/ai-skills",
		icon: <Sparkles className="size-5" />,
	},
	{
		title: "Agent SDK",
		description:
			"Build and deploy AI agents with tools, hooks, durable state, and workflows.",
		href: "/agent-sdk",
		icon: <Bot className="size-5" />,
	},
];

export function AIToolingCards() {
	return (
		<div className="not-prose grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
			{tools.map((tool) => (
				<DocCard
					key={tool.href}
					item={tool}
					event="docs_ai_tooling_card_click"
				/>
			))}
		</div>
	);
}
