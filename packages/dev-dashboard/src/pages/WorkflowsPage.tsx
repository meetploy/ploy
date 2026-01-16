import { useQuery } from "@tanstack/react-query";
import { Ban, CheckCircle2, Clock, Loader2, XCircle } from "lucide-react";
import { Link, useParams } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fetchWorkflowExecutions, type WorkflowExecution } from "@/lib/api";

function ExecutionStatusBadge({ status }: { status: string }) {
	switch (status) {
		case "PENDING":
			return (
				<Badge variant="outline" className="gap-1">
					<Clock className="h-3 w-3" />
					Pending
				</Badge>
			);
		case "RUNNING":
			return (
				<Badge variant="outline" className="gap-1 border-blue-500 text-blue-500">
					<Loader2 className="h-3 w-3 animate-spin" />
					Running
				</Badge>
			);
		case "COMPLETED":
			return (
				<Badge variant="outline" className="gap-1 border-green-500 text-green-500">
					<CheckCircle2 className="h-3 w-3" />
					Completed
				</Badge>
			);
		case "FAILED":
			return (
				<Badge variant="outline" className="gap-1 border-red-500 text-red-500">
					<XCircle className="h-3 w-3" />
					Failed
				</Badge>
			);
		case "CANCELLED":
			return (
				<Badge variant="outline" className="gap-1 border-gray-500 text-gray-500">
					<Ban className="h-3 w-3" />
					Cancelled
				</Badge>
			);
		default:
			return <Badge variant="outline">{status}</Badge>;
	}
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

function WorkflowExecutionsTable({
	executions,
	isLoading,
	bindingName,
}: {
	executions: WorkflowExecution[] | undefined;
	isLoading: boolean;
	bindingName: string;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Recent Executions</CardTitle>
				<CardDescription>Workflow executions (auto-refreshes every 5 seconds)</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<div className="flex items-center justify-center py-8">
						<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
					</div>
				) : !executions?.length ? (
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
							{executions.map((execution) => (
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
											to={`/workflows/${bindingName}/${execution.id}`}
											className="flex items-center text-sm text-primary hover:underline"
										>
											View
										</Link>
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
			</CardContent>
		</Card>
	);
}

export function WorkflowsPage() {
	const { binding } = useParams<{ binding: string }>();
	const bindingName = binding || "";

	const { data: executionsData, isLoading: executionsLoading } = useQuery({
		queryKey: ["workflowExecutions", bindingName],
		queryFn: () => fetchWorkflowExecutions(bindingName, 20),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<h2 className="text-3xl font-bold tracking-tight">Workflow: {bindingName}</h2>

				<WorkflowExecutionsTable
					executions={executionsData?.executions}
					isLoading={executionsLoading}
					bindingName={bindingName}
				/>
			</div>
		</div>
	);
}
