import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Ban, CheckCircle2, Clock, Loader2, XCircle } from "lucide-react";
import { Link, useParams } from "react-router-dom";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fetchWorkflowExecution, type WorkflowStep } from "@/lib/api";
import { cn } from "@/lib/utils";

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

function StepIcon({ status }: { status: string }) {
	switch (status) {
		case "COMPLETED":
			return <CheckCircle2 className="h-5 w-5 text-green-500" />;
		case "RUNNING":
			return <Loader2 className="h-5 w-5 text-blue-500 animate-spin" />;
		case "FAILED":
			return <XCircle className="h-5 w-5 text-red-500" />;
		case "PENDING":
		default:
			return <Clock className="h-5 w-5 text-gray-400" />;
	}
}

function getStatusColor(status: string): string {
	switch (status) {
		case "COMPLETED":
			return "bg-green-500";
		case "RUNNING":
			return "bg-blue-500";
		case "FAILED":
			return "bg-red-500";
		case "PENDING":
		default:
			return "bg-gray-300 dark:bg-gray-600";
	}
}

function StepTimeline({ steps }: { steps: WorkflowStep[] }) {
	if (steps.length === 0) {
		return (
			<div className="text-center py-8 text-muted-foreground">
				No steps recorded for this execution
			</div>
		);
	}

	// Calculate total duration for the progress bar
	const totalDuration = steps.reduce((acc, step) => acc + (step.durationMs || 0), 0);

	return (
		<div className="space-y-4">
			{/* Duration bar visualization */}
			{totalDuration > 0 && (
				<div className="mb-6">
					<div className="flex items-center justify-between text-sm text-muted-foreground mb-2">
						<span>Total Duration</span>
						<span>{formatDuration(totalDuration)}</span>
					</div>
					<div className="h-3 bg-muted rounded-full overflow-hidden flex">
						{steps.map((step, index) => {
							const width = step.durationMs ? (step.durationMs / totalDuration) * 100 : 0;
							return (
								<div
									key={step.id}
									className={cn(
										getStatusColor(step.status),
										"h-full transition-all",
										index > 0 && "border-l border-background",
									)}
									style={{ width: `${width}%` }}
									title={`${step.stepName}: ${formatDuration(step.durationMs)}`}
								/>
							);
						})}
					</div>
				</div>
			)}

			{/* Step list */}
			<div className="relative">
				{steps.map((step, index) => (
					<div key={step.id} className="relative pb-6 last:pb-0">
						{/* Connecting line */}
						{index < steps.length - 1 && (
							<div
								className={cn(
									"absolute left-[9px] top-6 w-0.5 h-full -ml-px",
									step.status === "COMPLETED" ? "bg-green-200 dark:bg-green-900" : "bg-muted",
								)}
							/>
						)}

						<div className="flex gap-4">
							{/* Icon */}
							<div className="flex-shrink-0 relative z-10 bg-background">
								<StepIcon status={step.status} />
							</div>

							{/* Content */}
							<div className="flex-1 min-w-0">
								<div className="flex items-center justify-between">
									<div className="flex items-center gap-2">
										<span className="font-medium">{step.stepName}</span>
										<span className="text-xs text-muted-foreground">
											(Step {step.stepIndex + 1})
										</span>
									</div>
									<span className="text-sm font-mono text-muted-foreground">
										{formatDuration(step.durationMs)}
									</span>
								</div>

								{/* Error message */}
								{step.errorMessage && (
									<div className="mt-2 p-2 rounded bg-red-50 dark:bg-red-950 text-red-700 dark:text-red-300 text-sm font-mono">
										{step.errorMessage}
									</div>
								)}

								{/* Output */}
								{step.output && step.status === "COMPLETED" && (
									<details className="mt-2">
										<summary className="text-xs text-muted-foreground cursor-pointer hover:text-foreground">
											View output
										</summary>
										<pre className="mt-1 p-2 rounded bg-muted text-xs font-mono overflow-x-auto">
											{JSON.stringify(step.output, null, 2)}
										</pre>
									</details>
								)}

								<div className="mt-1 text-xs text-muted-foreground">
									{new Date(step.createdAt).toLocaleString()}
								</div>
							</div>
						</div>
					</div>
				))}
			</div>
		</div>
	);
}

export function WorkflowExecutionPage() {
	const { binding, executionId } = useParams<{ binding: string; executionId: string }>();
	const bindingName = binding || "";
	const execId = executionId || "";

	const { data, isLoading } = useQuery({
		queryKey: ["workflowExecution", bindingName, execId],
		queryFn: () => fetchWorkflowExecution(bindingName, execId),
		enabled: !!bindingName && !!execId,
		refetchInterval: 5000,
	});

	const execution = data?.execution;
	const steps = data?.steps || [];

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center gap-4">
					<Link to={`/workflows/${bindingName}`}>
						<Button variant="ghost" size="sm">
							<ArrowLeft className="mr-2 h-4 w-4" />
							Back
						</Button>
					</Link>
					<h2 className="text-3xl font-bold tracking-tight">
						Execution: {execId.slice(0, 8)}...
					</h2>
				</div>

				{isLoading ? (
					<div className="flex items-center justify-center py-8">
						<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
					</div>
				) : execution ? (
					<>
						<Card>
							<CardHeader>
								<div className="flex items-center justify-between">
									<div>
										<CardTitle>Execution Details</CardTitle>
										<CardDescription>
											{execution.startedAt
												? `Started ${new Date(execution.startedAt).toLocaleString()}`
												: "Not started yet"}
										</CardDescription>
									</div>
									<ExecutionStatusBadge status={execution.status} />
								</div>
							</CardHeader>
							<CardContent>
								<div className="grid grid-cols-2 md:grid-cols-4 gap-4">
									<div>
										<p className="text-sm text-muted-foreground">Duration</p>
										<p className="font-mono">{formatDuration(execution.durationMs)}</p>
									</div>
									<div>
										<p className="text-sm text-muted-foreground">Steps Completed</p>
										<p className="font-mono">
											{execution.stepsCompleted} / {execution.stepsCount}
										</p>
									</div>
									<div>
										<p className="text-sm text-muted-foreground">Created</p>
										<p className="font-mono text-sm">
											{new Date(execution.createdAt).toLocaleString()}
										</p>
									</div>
									{execution.completedAt && (
										<div>
											<p className="text-sm text-muted-foreground">Completed</p>
											<p className="font-mono text-sm">
												{new Date(execution.completedAt).toLocaleString()}
											</p>
										</div>
									)}
								</div>
								{execution.errorMessage && (
									<div className="mt-4 p-3 rounded bg-red-50 dark:bg-red-950 text-red-700 dark:text-red-300 text-sm font-mono">
										{execution.errorMessage}
									</div>
								)}
							</CardContent>
						</Card>

						<Card>
							<CardHeader>
								<CardTitle>Steps</CardTitle>
								<CardDescription>Workflow step execution timeline</CardDescription>
							</CardHeader>
							<CardContent>
								<StepTimeline steps={steps} />
							</CardContent>
						</Card>
					</>
				) : (
					<div className="text-center py-8 text-muted-foreground">Execution not found</div>
				)}
			</div>
		</div>
	);
}
