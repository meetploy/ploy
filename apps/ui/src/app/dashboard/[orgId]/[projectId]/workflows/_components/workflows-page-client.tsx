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
			<div className="flex-1 space-y-8 pt-6">
				{/* Header */}
				<div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
					<div>
						<h1 className="text-3xl font-bold dark:text-white text-gray-900 mb-2">
							Workflows
						</h1>
						{currentBinding && (
							<div className="text-sm dark:text-gray-500 text-gray-500">
								Binding: {currentBinding.bindingName}
							</div>
						)}
					</div>

					{bindings.length >= 1 && (
						<div className="flex items-center gap-3">
							<span className="text-sm dark:text-gray-400 text-gray-500">
								Workflow:
							</span>
							<Select
								value={selectedWorkflowId}
								onValueChange={setSelectedWorkflowId}
							>
								<SelectTrigger className="w-auto min-w-[200px] dark:bg-[#1a1a1a] bg-white dark:border-white/[0.08] border-gray-200 dark:hover:bg-white/[0.02] hover:bg-black/[0.02]">
									<div className="flex items-center gap-2">
										<span className="text-sm font-medium dark:text-white text-gray-900">
											{currentBinding?.workflowName || "Select workflow"}
										</span>
										<span className="text-xs dark:text-gray-600 text-gray-400 uppercase tracking-wider">
											({currentBinding?.bindingName || ""})
										</span>
									</div>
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
