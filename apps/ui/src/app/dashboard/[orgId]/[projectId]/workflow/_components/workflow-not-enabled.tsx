"use client";

import { Workflow } from "lucide-react";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

export function WorkflowNotEnabled() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Workflows</h2>
				</div>
				<Card>
					<CardHeader>
						<CardTitle className="flex items-center gap-2">
							<Workflow className="h-5 w-5" />
							Workflows Not Enabled
						</CardTitle>
						<CardDescription>
							This project does not have workflow support enabled.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<p className="text-sm text-muted-foreground">
							To use workflows, enable Queue in your project settings. Workflows
							allow you to define multi-step processes that execute sequentially
							with guaranteed delivery.
						</p>
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
