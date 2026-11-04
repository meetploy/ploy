"use client";

import { Check, GitBranch, Github } from "lucide-react";

import { Step } from "@/components/ui/stepper";

import { cn } from "@meetploy/storybook";

import type { SourceProviderChoice } from "@/lib/source-provider";

const OPTIONS: {
	value: SourceProviderChoice;
	title: string;
	description: string;
	points: string[];
	icon: typeof Github;
}[] = [
	{
		value: "ploy",
		title: "Ploy Git · Cloud storage",
		description: "Create a private, cloud-hosted repository on Ploy.",
		points: [
			"No GitHub account needed",
			"Push with git, the CLI or Claude Code",
			"Move to GitHub any time",
		],
		icon: GitBranch,
	},
	{
		value: "github",
		title: "GitHub",
		description: "Connect an existing GitHub repository or create a new one.",
		points: [
			"Deploy on every push and pull request",
			"Commit statuses and PR comments",
			"Requires the Ploy GitHub App",
		],
		icon: Github,
	},
];

export function SourceSelectStep({
	value,
	onChange,
}: {
	value: SourceProviderChoice;
	onChange: (value: SourceProviderChoice) => void;
}) {
	return (
		<Step>
			<div className="space-y-6">
				<div className="space-y-2 text-center">
					<h2 className="text-2xl font-semibold">Where does your code live?</h2>
					<p className="text-muted-foreground">
						Pick how Ploy gets your code. You can change this per project later.
					</p>
				</div>
				<div
					role="radiogroup"
					aria-label="Source"
					className="grid gap-4 sm:grid-cols-2"
				>
					{OPTIONS.map((option) => {
						const selected = value === option.value;
						const Icon = option.icon;
						return (
							<button
								key={option.value}
								type="button"
								role="radio"
								aria-checked={selected}
								data-testid={`source-option-${option.value}`}
								onClick={() => {
									onChange(option.value);
								}}
								className={cn(
									"relative flex flex-col gap-3 rounded-lg border p-5 text-left transition-colors hover:bg-accent/50",
									selected && "border-primary ring-1 ring-primary",
								)}
							>
								{selected ? (
									<span className="absolute right-4 top-4 flex h-5 w-5 items-center justify-center rounded-full bg-primary text-primary-foreground">
										<Check className="h-3 w-3" />
									</span>
								) : null}
								<span className="flex items-center gap-2 text-base font-semibold">
									<Icon className="h-5 w-5" />
									{option.title}
								</span>
								<span className="text-sm text-muted-foreground">
									{option.description}
								</span>
								<ul className="space-y-1 text-sm">
									{option.points.map((point) => (
										<li key={point} className="flex items-start gap-2">
											<Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
											{point}
										</li>
									))}
								</ul>
							</button>
						);
					})}
				</div>
			</div>
		</Step>
	);
}
