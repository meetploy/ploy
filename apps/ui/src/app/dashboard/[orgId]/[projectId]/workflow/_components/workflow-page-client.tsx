"use client";

import { useState } from "react";

import { ExecutionsTable } from "./executions-table";
import { WorkflowStats } from "./workflow-stats";

interface WorkflowPageClientProps {
	projectId: string;
}

export function WorkflowPageClient({ projectId }: WorkflowPageClientProps) {
	const [selectedExecutionId, setSelectedExecutionId] = useState<string | null>(
		null,
	);

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Workflows</h2>
				</div>

				<WorkflowStats projectId={projectId} />

				<ExecutionsTable
					projectId={projectId}
					selectedExecutionId={selectedExecutionId}
					onSelectExecution={setSelectedExecutionId}
				/>
			</div>
		</div>
	);
}
