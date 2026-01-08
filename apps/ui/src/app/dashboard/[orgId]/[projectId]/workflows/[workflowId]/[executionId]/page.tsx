"use client";

import { ArrowLeft, Loader2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";

import { ExecutionStatusBadge } from "@/app/dashboard/[orgId]/[projectId]/workflows/_components/execution-status-badge";
import { StepTimeline } from "@/app/dashboard/[orgId]/[projectId]/workflows/_components/step-timeline";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { useApi } from "@/lib/fetch-client";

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

export default function ExecutionDetailPage() {
	const api = useApi();
	const params = useParams();
	const orgId = params.orgId as string;
	const projectId = params.projectId as string;
	const workflowId = params.workflowId as string;
	const executionId = params.executionId as string;

	const { data, isLoading, error } = api.useQuery(
		"get",
		"/projects/{id}/workflows/{workflowId}/executions/{executionId}",
		{
			params: {
				path: { id: projectId, workflowId, executionId },
			},
		},
		{
			refetchInterval: (query) => {
				const status = query.state.data?.execution?.status;
				// Keep refreshing if the execution is still running
				if (status === "PENDING" || status === "RUNNING") {
					return 2000;
				}
				return false;
			},
		},
	);

	if (isLoading) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-center py-16">
						<Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
					</div>
				</div>
			</div>
		);
	}

	if (error || !data) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-center py-16 text-muted-foreground">
						Failed to load execution details
					</div>
				</div>
			</div>
		);
	}

	const { execution, steps } = data;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				{/* Header */}
				<div className="flex items-center gap-4">
					<Link href={`/dashboard/${orgId}/${projectId}/workflows`}>
						<Button variant="ghost" size="sm">
							<ArrowLeft className="h-4 w-4 mr-2" />
							Back to Workflows
						</Button>
					</Link>
				</div>

				<div className="flex items-center justify-between">
					<div>
						<h2 className="text-3xl font-bold tracking-tight">
							Execution Details
						</h2>
						<p className="text-muted-foreground mt-1">
							{execution.workflowName}
						</p>
					</div>
					<ExecutionStatusBadge status={execution.status} />
				</div>

				{/* Execution Info */}
				<div className="grid gap-4 md:grid-cols-3">
					<Card>
						<CardHeader className="pb-2">
							<CardTitle className="text-sm font-medium">Duration</CardTitle>
						</CardHeader>
						<CardContent>
							<div className="text-2xl font-bold">
								{formatDuration(execution.durationMs)}
							</div>
						</CardContent>
					</Card>
					<Card>
						<CardHeader className="pb-2">
							<CardTitle className="text-sm font-medium">Started</CardTitle>
						</CardHeader>
						<CardContent>
							<div className="text-sm">
								{execution.startedAt
									? new Date(execution.startedAt).toLocaleString()
									: "Not started"}
							</div>
						</CardContent>
					</Card>
					<Card>
						<CardHeader className="pb-2">
							<CardTitle className="text-sm font-medium">Completed</CardTitle>
						</CardHeader>
						<CardContent>
							<div className="text-sm">
								{execution.completedAt
									? new Date(execution.completedAt).toLocaleString()
									: "In progress"}
							</div>
						</CardContent>
					</Card>
				</div>

				{/* Error Message */}
				{execution.errorMessage && (
					<Card className="border-red-200 dark:border-red-900">
						<CardHeader className="pb-2">
							<CardTitle className="text-sm font-medium text-red-600 dark:text-red-400">
								Error
							</CardTitle>
						</CardHeader>
						<CardContent>
							<pre className="text-sm font-mono text-red-600 dark:text-red-400 whitespace-pre-wrap">
								{execution.errorMessage}
							</pre>
						</CardContent>
					</Card>
				)}

				{/* Input/Output */}
				<div className="grid gap-4 md:grid-cols-2">
					<Card>
						<CardHeader>
							<CardTitle className="text-sm font-medium">Input</CardTitle>
							<CardDescription>Data passed to the workflow</CardDescription>
						</CardHeader>
						<CardContent>
							{execution.input ? (
								<pre className="text-xs font-mono bg-muted p-3 rounded overflow-x-auto">
									{JSON.stringify(execution.input, null, 2)}
								</pre>
							) : (
								<span className="text-muted-foreground text-sm">No input</span>
							)}
						</CardContent>
					</Card>
					<Card>
						<CardHeader>
							<CardTitle className="text-sm font-medium">Output</CardTitle>
							<CardDescription>Result from the workflow</CardDescription>
						</CardHeader>
						<CardContent>
							{execution.output ? (
								<pre className="text-xs font-mono bg-muted p-3 rounded overflow-x-auto">
									{JSON.stringify(execution.output, null, 2)}
								</pre>
							) : (
								<span className="text-muted-foreground text-sm">
									No output yet
								</span>
							)}
						</CardContent>
					</Card>
				</div>

				{/* Step Timeline */}
				<Card>
					<CardHeader>
						<CardTitle>Step Execution Timeline</CardTitle>
						<CardDescription>
							{steps.length} step{steps.length !== 1 ? "s" : ""} in this
							execution
						</CardDescription>
					</CardHeader>
					<CardContent>
						<StepTimeline steps={steps} />
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
