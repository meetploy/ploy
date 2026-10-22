import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useParams } from "react-router-dom";

import {
	EmptyState,
	LoadingState,
	PageHeader,
	TruncatedId,
} from "@/components/shared";
import { ExecutionStatusBadge } from "@/components/status-badges";
import { fetchWorkflowExecutions, type WorkflowExecution } from "@/lib/api";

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

const PAGE_SIZE = 20;

const STATUS_OPTIONS = [
	{ value: "", label: "All statuses" },
	{ value: "pending", label: "Pending" },
	{ value: "running", label: "Running" },
	{ value: "completed", label: "Completed" },
	{ value: "failed", label: "Failed" },
	{ value: "cancelled", label: "Cancelled" },
];

const SINCE_OPTIONS = [
	{ value: "", label: "All time" },
	{ value: "1h", label: "Last hour" },
	{ value: "24h", label: "Last 24 hours" },
	{ value: "7d", label: "Last 7 days" },
	{ value: "30d", label: "Last 30 days" },
];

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

	const [statusFilter, setStatusFilter] = useState("");
	const [sinceFilter, setSinceFilter] = useState("");
	const [page, setPage] = useState(0);

	const offset = page * PAGE_SIZE;

	const { data, isLoading } = useQuery({
		queryKey: [
			"workflowExecutions",
			bindingName,
			statusFilter,
			sinceFilter,
			page,
		],
		queryFn: () =>
			fetchWorkflowExecutions(
				bindingName,
				PAGE_SIZE,
				offset,
				statusFilter || undefined,
				sinceFilter || undefined,
			),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	const totalPages = data ? Math.ceil(data.total / PAGE_SIZE) : 0;

	const resetPage = () => setPage(0);

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<PageHeader title={`Workflow: ${bindingName}`} />

				{/* Filters */}
				<div className="flex items-center gap-3 flex-wrap">
					<select
						value={statusFilter}
						onChange={(e) => {
							setStatusFilter(e.target.value);
							resetPage();
						}}
						className="text-sm border rounded px-2 py-1 bg-background"
					>
						{STATUS_OPTIONS.map((o) => (
							<option key={o.value} value={o.value}>
								{o.label}
							</option>
						))}
					</select>

					<select
						value={sinceFilter}
						onChange={(e) => {
							setSinceFilter(e.target.value);
							resetPage();
						}}
						className="text-sm border rounded px-2 py-1 bg-background"
					>
						{SINCE_OPTIONS.map((o) => (
							<option key={o.value} value={o.value}>
								{o.label}
							</option>
						))}
					</select>

					{data && (
						<span className="text-sm text-muted-foreground">
							{data.total} total
						</span>
					)}
				</div>

				<WorkflowExecutionsTable
					executions={data?.executions}
					isLoading={isLoading}
					bindingName={bindingName}
				/>

				{/* Pagination */}
				{totalPages > 1 && (
					<div className="flex items-center justify-between pt-2">
						<button
							className="text-sm px-3 py-1 border rounded disabled:opacity-40"
							disabled={page === 0}
							onClick={() => setPage((p) => p - 1)}
						>
							Previous
						</button>
						<span className="text-sm text-muted-foreground">
							Page {page + 1} of {totalPages}
						</span>
						<button
							className="text-sm px-3 py-1 border rounded disabled:opacity-40"
							disabled={page >= totalPages - 1}
							onClick={() => setPage((p) => p + 1)}
						>
							Next
						</button>
					</div>
				)}
			</div>
		</div>
	);
}
