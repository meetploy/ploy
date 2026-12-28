import { ArrowRight } from "lucide-react";
import Link from "next/link";

import { CodeBlock } from "./code-block";
import { SectionHeading } from "./section-heading";

const targets = [
	{
		title: "Websites",
		description:
			"Next.js, Vite, TanStack Start, or plain HTML. Server rendering and API routes run as workers that scale to zero between visits.",
		file: "apps/web/ploy.yaml",
		code: `kind: nextjs
build: pnpm build
db:
  DB: acme`,
		points: [
			"A preview URL for every branch",
			"Redeploy any earlier deployment to roll back",
			"Visitors stay on the version that served their page while you ship",
			"Database migrations applied from the repository on deploy",
		],
		links: [
			{ label: "Push to deploy", href: "/features/auto-deploys" },
			{ label: "Static sites and frontends", href: "/features/static-sites" },
			{ label: "Skew protection", href: "/features/skew-protection" },
		],
	},
	{
		title: "Agents",
		description:
			"Start from createAgent() in the Agent SDK, or write your own loop as a workflow. Each step is saved, so a failed model call does not start the run over.",
		file: "apps/agent/src/index.ts",
		code: `export default createAgent({
  systemPrompt: "You help Acme customers.",
  tools: [lookupOrder, issueRefund],
  handle,
});`,
		points: [
			"Runs that last hours, one durable step at a time",
			"Sandboxes for shell commands and generated code",
			"Model access with no provider keys to manage",
			"Memory and history kept separate for each user",
		],
		links: [
			{ label: "Durable workflows", href: "/features/workflows" },
			{ label: "Sandboxes", href: "/features/sandboxes" },
			{ label: "AI gateway", href: "/features/ai" },
		],
	},
];

export function DeployTargets() {
	return (
		<section className="border-t border-border py-16 md:py-24">
			<div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
				<SectionHeading title="The site and the agent, from one repository">
					Give each one its own ploy.yaml and a single push deploys both. They
					can share a database or a queue by using the same name for it.
				</SectionHeading>

				<div className="grid gap-px border border-border bg-border lg:grid-cols-2">
					{targets.map((target) => (
						<article
							key={target.title}
							className="flex min-w-0 flex-col bg-background p-6 sm:p-10"
						>
							<h3 className="text-2xl font-bold tracking-tight">
								{target.title}
							</h3>
							<p className="mt-3 text-pretty leading-relaxed text-muted-foreground lg:min-h-[5.25rem]">
								{target.description}
							</p>
							<div className="mt-8 border border-border bg-muted/40">
								<div className="border-b border-border px-4 py-2.5 font-mono text-xs text-muted-foreground">
									{target.file}
								</div>
								<CodeBlock
									code={target.code}
									className="px-4 py-4 lg:min-h-[9.5rem]"
								/>
							</div>
							<ul className="mt-8 divide-y divide-border border-y border-border">
								{target.points.map((point) => (
									<li key={point} className="py-3 text-sm leading-relaxed">
										{point}
									</li>
								))}
							</ul>
							<div className="mt-auto flex flex-wrap gap-x-6 gap-y-2 pt-8">
								{target.links.map((link) => (
									<Link
										key={link.href}
										href={link.href}
										className="inline-flex items-center gap-1.5 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
									>
										{link.label}
										<ArrowRight className="size-3.5" />
									</Link>
								))}
							</div>
						</article>
					))}
				</div>
			</div>
		</section>
	);
}
