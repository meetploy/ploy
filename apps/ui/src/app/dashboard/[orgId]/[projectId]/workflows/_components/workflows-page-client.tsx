"use client";

import { ChevronRight, Loader2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { useApi } from "@/lib/fetch-client";

import { ExecutionStatusBadge } from "./execution-status-badge";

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

function formatDuration(ms: number | null): string {
	if (ms === null) {
		return "-";
	}
	if (ms < 1000) {
		return `${ms}ms`;
	}
	if (ms < 60000) {
		return `${(ms / 1000).toFixed(1)}s`;
	}
	return `${(ms / 60000).toFixed(1)}m`;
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

				{/* Executions Table */}
				<Card>
					<CardHeader>
						<CardTitle>Recent Executions</CardTitle>
						<CardDescription>
							Workflow executions (auto-refreshes every 5 seconds)
						</CardDescription>
					</CardHeader>
					<CardContent>
						{executionsLoading ? (
							<div className="flex items-center justify-center py-8">
								<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
							</div>
						) : executionsData?.executions?.length === 0 ? (
							<div className="flex items-center justify-center py-8 text-muted-foreground">
								No executions for this workflow
							</div>
						) : (
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>ID</TableHead>
										<TableHead>Status</TableHead>
										<TableHead>Steps</TableHead>
										<TableHead>Duration</TableHead>
										<TableHead>Started</TableHead>
										<TableHead />
									</TableRow>
								</TableHeader>
								<TableBody>
									{executionsData?.executions?.map((execution) => (
										<TableRow key={execution.id}>
											<TableCell className="font-mono text-xs">
												{execution.id.slice(0, 8)}...
											</TableCell>
											<TableCell>
												<ExecutionStatusBadge status={execution.status} />
											</TableCell>
											<TableCell>
												<span className="text-sm">
													{execution.stepsCompleted}/{execution.stepsCount}
												</span>
											</TableCell>
											<TableCell className="text-sm">
												{formatDuration(execution.durationMs)}
											</TableCell>
											<TableCell className="text-xs text-muted-foreground">
												{execution.startedAt
													? new Date(execution.startedAt).toLocaleString()
													: "-"}
											</TableCell>
											<TableCell>
												<Link
													href={`/dashboard/${orgId}/${projectId}/workflows/${selectedWorkflowId}/${execution.id}`}
													className="flex items-center text-sm text-primary hover:underline"
												>
													View
													<ChevronRight className="h-4 w-4" />
												</Link>
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						)}
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
