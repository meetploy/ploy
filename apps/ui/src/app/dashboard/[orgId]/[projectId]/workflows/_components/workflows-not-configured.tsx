"use client";

import { WorkflowsEmptyState } from "@/components/workflows";

export function WorkflowsNotConfigured() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Workflows</h2>
				</div>
				<WorkflowsEmptyState
					title="No Workflow Bindings Configured"
					description="This project does not have any workflow bindings configured."
				/>
			</div>
		</div>
	);
}
