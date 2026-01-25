"use client";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

import type { LucideIcon } from "lucide-react";

interface ConfigExample {
	code: string;
	bindingExamples: string[];
}

interface ResourceEmptyStateProps {
	icon: LucideIcon;
	title?: string;
	description?: string;
	showConfigInstructions?: boolean;
	resourceName: string;
	configExample?: ConfigExample;
}

export function ResourceEmptyState({
	icon: Icon,
	title,
	description,
	showConfigInstructions = true,
	resourceName,
	configExample,
}: ResourceEmptyStateProps) {
	const defaultTitle = `No ${resourceName}`;
	const defaultDescription = `No ${resourceName.toLowerCase()} found.`;

	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<Icon className="h-5 w-5" />
					{title ?? defaultTitle}
				</CardTitle>
				<CardDescription>{description ?? defaultDescription}</CardDescription>
			</CardHeader>
			{showConfigInstructions && configExample && (
				<CardContent>
					<p className="text-sm text-muted-foreground">
						To use {resourceName.toLowerCase()}, add{" "}
						{resourceName.toLowerCase()} bindings in your{" "}
						<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
							ploy.yaml
						</code>{" "}
						file. For example:
					</p>
					<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
						{configExample.code}
					</pre>
					<p className="mt-3 text-sm text-muted-foreground">
						This creates {configExample.bindingExamples.length}{" "}
						{resourceName.toLowerCase()} binding
						{configExample.bindingExamples.length > 1 ? "s" : ""}:{" "}
						{configExample.bindingExamples.map((binding, index) => (
							<span key={binding}>
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									{binding}
								</code>
								{index < configExample.bindingExamples.length - 1 && " and "}
							</span>
						))}
						. {resourceName} are automatically created when first deployed.
					</p>
				</CardContent>
			)}
		</Card>
	);
}
