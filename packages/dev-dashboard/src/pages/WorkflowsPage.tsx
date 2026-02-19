import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	formatDuration,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Time,
} from "@meetploy/storybook";
import {
	EmptyState,
	LoadingState,
	PageHeader,
	TruncatedId,
} from "@/components/shared";
import { ExecutionStatusBadge } from "@/components/status-badges";
import { fetchWorkflowExecutions, type WorkflowExecution } from "@/lib/api";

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
				<CardDescription>
					Workflow executions (auto-refreshes every 5 seconds)
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<LoadingState />
				) : !executions?.length ? (
					<EmptyState>No executions for this workflow</EmptyState>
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
									<TableCell>
										<TruncatedId id={execution.id} />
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
									<TableCell>
										{execution.startedAt ? (
											<Time timestamp={execution.startedAt} />
										) : (
											"-"
										)}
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
				<PageHeader title={`Workflow: ${bindingName}`} />

				<WorkflowExecutionsTable
					executions={executionsData?.executions}
					isLoading={executionsLoading}
					bindingName={bindingName}
				/>
			</div>
		</div>
	);
}
