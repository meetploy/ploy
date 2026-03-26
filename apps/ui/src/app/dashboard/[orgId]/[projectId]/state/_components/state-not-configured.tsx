"use client";

import { Archive } from "lucide-react";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

export function StateNotConfigured() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">State</h2>
				</div>
				<Card>
					<CardHeader>
						<CardTitle className="flex items-center gap-2">
							<Archive className="h-5 w-5" />
							No State Bindings Configured
						</CardTitle>
						<CardDescription>
							This project does not have any state bindings configured.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<p className="text-sm text-muted-foreground">
							State stores are automatically created when you deploy a project
							with state bindings configured in your{" "}
							<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
								ploy.yaml
							</code>{" "}
							file. For example:
						</p>
						<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
							{`state:
  MY_STATE: default`}
						</pre>
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
