"use client";

import { useParams } from "next/navigation";
import { useState } from "react";

import {
	WorkflowExecutionsTable,
	type WorkflowExecution,
} from "@/components/workflows";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import { useApi } from "@/lib/fetch-client";

interface WorkflowBinding {
	id: string;
	bindingName: string;
	workflowId: string;
	workflowName: string;
}

interface WorkflowsPageClientProps {
	projectId: string;
	bindings: WorkflowBinding[];
}

export function WorkflowsPageClient({
	projectId,
	bindings,
}: WorkflowsPageClientProps) {
	const api = useApi();
	const params = useParams();
	const orgId = params.orgId as string;
	const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>(
		bindings[0]?.workflowId || "",
	);

	const currentBinding = bindings.find(
		(b) => b.workflowId === selectedWorkflowId,
	);

	const { data: executionsData, isLoading: executionsLoading } = api.useQuery(
		"get",
		"/projects/{id}/workflows/{workflowId}/executions",
		{
			params: {
				path: { id: projectId, workflowId: selectedWorkflowId },
				query: { limit: "20" },
			},
		},
		{
			enabled: !!selectedWorkflowId,
			refetchInterval: 5000,
		},
	);

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Workflows</h2>
					{bindings.length >= 1 && (
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Workflow:</span>
							<Select
								value={selectedWorkflowId}
								onValueChange={setSelectedWorkflowId}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select workflow" />
								</SelectTrigger>
								<SelectContent>
									{bindings.map((binding) => (
										<SelectItem key={binding.id} value={binding.workflowId}>
											{binding.workflowName}
											<span className="ml-2 text-xs text-muted-foreground">
												({binding.bindingName})
											</span>
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					)}
				</div>

				{currentBinding && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>Binding: {currentBinding.bindingName}</span>
					</div>
				)}

				<WorkflowExecutionsTable
					executions={
						executionsData?.executions as WorkflowExecution[] | undefined
					}
					isLoading={executionsLoading}
					orgId={orgId}
					projectId={projectId}
					workflowId={selectedWorkflowId}
				/>
			</div>
		</div>
	);
}
