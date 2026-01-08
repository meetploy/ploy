"use client";

import { GitBranchPlus } from "lucide-react";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

export function WorkflowsNotConfigured() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Workflows</h2>
				</div>
				<Card>
					<CardHeader>
						<CardTitle className="flex items-center gap-2">
							<GitBranchPlus className="h-5 w-5" />
							No Workflow Bindings Configured
						</CardTitle>
						<CardDescription>
							This project does not have any workflow bindings configured.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<p className="text-sm text-muted-foreground">
							To use workflows, add workflow bindings in your{" "}
							<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
								ploy.yaml
							</code>{" "}
							file. For example:
						</p>
						<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
							{`workflow:
  ORDER_FLOW: order-processing
  ONBOARDING: user-onboarding`}
						</pre>
						<p className="mt-3 text-sm text-muted-foreground">
							This creates two workflow bindings:{" "}
							<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
								env.ORDER_FLOW
							</code>{" "}
							and{" "}
							<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
								env.ONBOARDING
							</code>
							. Workflows are automatically created when first deployed.
						</p>
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
