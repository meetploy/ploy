"use client";

import { formatDistanceToNow } from "date-fns";
import { Ban, RotateCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/lib/components/dialog";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import { Skeleton } from "@/lib/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { useApi } from "@/lib/fetch-client";

interface ExecutionsTableProps {
	projectId: string;
	selectedExecutionId: string | null;
	onSelectExecution: (id: string | null) => void;
}

type ExecutionStatus =
	| "pending"
	| "running"
	| "completed"
	| "failed"
	| "cancelled";

const statusVariants: Record<
	ExecutionStatus,
	"default" | "secondary" | "destructive" | "outline"
> = {
	pending: "outline",
	running: "secondary",
	completed: "default",
	failed: "destructive",
	cancelled: "outline",
};

const statusLabels: Record<ExecutionStatus, string> = {
	pending: "Pending",
	running: "Running",
	completed: "Completed",
	failed: "Failed",
	cancelled: "Cancelled",
};

type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped";

const stepStatusVariants: Record<
	StepStatus,
	"default" | "secondary" | "destructive" | "outline"
> = {
	pending: "outline",
	running: "secondary",
	completed: "default",
	failed: "destructive",
	skipped: "outline",
};

export function ExecutionsTable({
	projectId,
	selectedExecutionId,
	onSelectExecution,
}: ExecutionsTableProps) {
	const api = useApi();
	const [statusFilter, setStatusFilter] = useState<string>("all");

	const { data, isLoading, error, refetch } = api.useQuery(
		"get",
		"/projects/{id}/workflow/executions",
		{
			params: {
				path: { id: projectId },
				query: {
					status: statusFilter !== "all" ? (statusFilter as any) : undefined,
					limit: 50,
				},
			},
		},
		{
			refetchInterval: 5000,
		},
	);

	const { data: executionDetails, isLoading: detailsLoading } = api.useQuery(
		"get",
		"/projects/{id}/workflow/executions/{executionId}",
		{
			params: {
				path: { id: projectId, executionId: selectedExecutionId || "" },
			},
		},
		{
			enabled: !!selectedExecutionId,
		},
	);

	const cancelMutation = api.useMutation(
		"post",
		"/projects/{id}/workflow/executions/{executionId}/cancel",
	);

	const retryMutation = api.useMutation(
		"post",
		"/projects/{id}/workflow/executions/{executionId}/retry",
	);

	const handleCancel = async (executionId: string) => {
		try {
			await cancelMutation.mutateAsync({
				params: {
					path: { id: projectId, executionId },
				},
			});
			toast.success("Execution cancelled");
			refetch();
		} catch {
			toast.error("Failed to cancel execution");
		}
	};

	const handleRetry = async (executionId: string) => {
		try {
			await retryMutation.mutateAsync({
				params: {
					path: { id: projectId, executionId },
				},
			});
			toast.success("Execution retried");
			refetch();
		} catch {
			toast.error("Failed to retry execution");
		}
	};

	if (isLoading) {
		return (
			<Card>
				<CardHeader>
					<CardTitle>Executions</CardTitle>
				</CardHeader>
				<CardContent>
					<div className="space-y-2">
						{[...Array(5)].map((_, i) => (
							<Skeleton key={i} className="h-12 w-full" />
						))}
					</div>
				</CardContent>
			</Card>
		);
	}

	if (error) {
		return (
			<Card>
				<CardHeader>
					<CardTitle>Executions</CardTitle>
				</CardHeader>
				<CardContent>
					<p className="text-sm text-muted-foreground">
						Failed to load executions
					</p>
				</CardContent>
			</Card>
		);
	}

	const executions = data?.executions || [];

	return (
		<>
			<Card>
				<CardHeader>
					<div className="flex items-center justify-between">
						<div>
							<CardTitle>Executions</CardTitle>
							<CardDescription>
								{data?.total || 0} total executions
							</CardDescription>
						</div>
						<Select value={statusFilter} onValueChange={setStatusFilter}>
							<SelectTrigger className="w-40">
								<SelectValue placeholder="Filter by status" />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">All</SelectItem>
								<SelectItem value="pending">Pending</SelectItem>
								<SelectItem value="running">Running</SelectItem>
								<SelectItem value="completed">Completed</SelectItem>
								<SelectItem value="failed">Failed</SelectItem>
								<SelectItem value="cancelled">Cancelled</SelectItem>
							</SelectContent>
						</Select>
					</div>
				</CardHeader>
				<CardContent>
					{executions.length === 0 ? (
						<p className="text-sm text-muted-foreground py-8 text-center">
							No executions found
						</p>
					) : (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Workflow</TableHead>
									<TableHead>Status</TableHead>
									<TableHead>Started</TableHead>
									<TableHead>Completed</TableHead>
									<TableHead>Actions</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{executions.map((execution) => (
									<TableRow
										key={execution.id}
										className="cursor-pointer"
										onClick={() => onSelectExecution(execution.id)}
									>
										<TableCell className="font-mono text-sm">
											{execution.workflowName}
										</TableCell>
										<TableCell>
											<Badge
												variant={
													statusVariants[execution.status as ExecutionStatus]
												}
											>
												{statusLabels[execution.status as ExecutionStatus] ||
													execution.status}
											</Badge>
										</TableCell>
										<TableCell>
											{formatDistanceToNow(new Date(execution.startedAt), {
												addSuffix: true,
											})}
										</TableCell>
										<TableCell>
											{execution.completedAt
												? formatDistanceToNow(new Date(execution.completedAt), {
														addSuffix: true,
													})
												: "-"}
										</TableCell>
										<TableCell>
											<div className="flex gap-1">
												{(execution.status === "pending" ||
													execution.status === "running") && (
													<Button
														variant="ghost"
														size="sm"
														onClick={(e) => {
															e.stopPropagation();
															handleCancel(execution.id);
														}}
														disabled={cancelMutation.isPending}
													>
														<Ban className="h-4 w-4" />
													</Button>
												)}
												{execution.status === "failed" && (
													<Button
														variant="ghost"
														size="sm"
														onClick={(e) => {
															e.stopPropagation();
															handleRetry(execution.id);
														}}
														disabled={retryMutation.isPending}
													>
														<RotateCw className="h-4 w-4" />
													</Button>
												)}
											</div>
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
				</CardContent>
			</Card>

			<Dialog
				open={!!selectedExecutionId}
				onOpenChange={(open) => !open && onSelectExecution(null)}
			>
				<DialogContent className="max-w-3xl">
					<DialogHeader>
						<DialogTitle>Execution Details</DialogTitle>
						<DialogDescription>
							View workflow execution and step history
						</DialogDescription>
					</DialogHeader>

					{detailsLoading ? (
						<div className="space-y-4">
							<Skeleton className="h-20 w-full" />
							<Skeleton className="h-32 w-full" />
						</div>
					) : executionDetails?.execution ? (
						<div className="space-y-4">
							<div className="grid grid-cols-2 gap-4">
								<div>
									<h4 className="text-sm font-medium mb-1">Workflow</h4>
									<p className="font-mono text-sm">
										{executionDetails.execution.workflowName}
									</p>
								</div>
								<div>
									<h4 className="text-sm font-medium mb-1">Status</h4>
									<Badge
										variant={
											statusVariants[
												executionDetails.execution.status as ExecutionStatus
											]
										}
									>
										{statusLabels[
											executionDetails.execution.status as ExecutionStatus
										] || executionDetails.execution.status}
									</Badge>
								</div>
							</div>

							<div>
								<h4 className="text-sm font-medium mb-2">Input</h4>
								<pre className="bg-muted p-4 rounded-md text-sm overflow-auto max-h-32">
									{JSON.stringify(executionDetails.execution.input, null, 2)}
								</pre>
							</div>

							{executionDetails.execution.output !== null && (
								<div>
									<h4 className="text-sm font-medium mb-2">Output</h4>
									<pre className="bg-muted p-4 rounded-md text-sm overflow-auto max-h-32">
										{JSON.stringify(executionDetails.execution.output, null, 2)}
									</pre>
								</div>
							)}

							{executionDetails.execution.error && (
								<div>
									<h4 className="text-sm font-medium mb-2">Error</h4>
									<pre className="bg-destructive/10 text-destructive p-4 rounded-md text-sm overflow-auto">
										{executionDetails.execution.error}
									</pre>
								</div>
							)}

							{executionDetails.steps && executionDetails.steps.length > 0 && (
								<div>
									<h4 className="text-sm font-medium mb-2">Steps</h4>
									<Table>
										<TableHeader>
											<TableRow>
												<TableHead>#</TableHead>
												<TableHead>Step</TableHead>
												<TableHead>Status</TableHead>
												<TableHead>Started</TableHead>
												<TableHead>Completed</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{executionDetails.steps.map((step) => (
												<TableRow key={step.id}>
													<TableCell>{step.stepIndex + 1}</TableCell>
													<TableCell className="font-mono text-sm">
														{step.stepName}
													</TableCell>
													<TableCell>
														<Badge
															variant={
																stepStatusVariants[step.status as StepStatus]
															}
														>
															{step.status}
														</Badge>
													</TableCell>
													<TableCell>
														{formatDistanceToNow(new Date(step.startedAt), {
															addSuffix: true,
														})}
													</TableCell>
													<TableCell>
														{step.completedAt
															? formatDistanceToNow(
																	new Date(step.completedAt),
																	{
																		addSuffix: true,
																	},
																)
															: "-"}
													</TableCell>
												</TableRow>
											))}
										</TableBody>
									</Table>
								</div>
							)}

							<div className="flex justify-end gap-2">
								{(executionDetails.execution.status === "pending" ||
									executionDetails.execution.status === "running") && (
									<Button
										variant="outline"
										onClick={() => handleCancel(executionDetails.execution.id)}
										disabled={cancelMutation.isPending}
									>
										<Ban className="h-4 w-4 mr-2" />
										Cancel
									</Button>
								)}
								{executionDetails.execution.status === "failed" && (
									<Button
										onClick={() => handleRetry(executionDetails.execution.id)}
										disabled={retryMutation.isPending}
									>
										<RotateCw className="h-4 w-4 mr-2" />
										Retry
									</Button>
								)}
							</div>
						</div>
					) : (
						<p className="text-sm text-muted-foreground">
							Failed to load execution details
						</p>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}
