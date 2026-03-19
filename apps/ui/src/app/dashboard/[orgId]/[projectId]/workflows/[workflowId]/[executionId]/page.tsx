"use client";

import { ChevronLeft, Loader2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";

import { StepTimeline } from "@/app/dashboard/[orgId]/[projectId]/workflows/_components/step-timeline";
import {
	LogsViewer,
	makeTraceIdField,
	requestUrlField,
	type LogEntry,
} from "@/components/logs-viewer";
import { ExecutionStatusBadge } from "@/components/workflows";
import { useApi } from "@/lib/fetch-client";

import { formatDuration, GlassContainer, Time } from "@meetploy/storybook";

import type { ReactNode } from "react";

function MetricCard({
	label,
	value,
	subValue,
}: {
	label: string;
	value: ReactNode;
	subValue?: string;
}) {
	return (
		<GlassContainer rounded="xl" shadow="sm" className="p-6">
			<div className="flex flex-col h-full justify-between">
				<span className="text-sm font-medium dark:text-gray-400 text-gray-500 mb-4">
					{label}
				</span>
				<div>
					<div className="text-2xl font-bold dark:text-white text-gray-900">
						{value}
					</div>
					{subValue && (
						<div className="text-sm dark:text-gray-500 text-gray-500 mt-1">
							{subValue}
						</div>
					)}
				</div>
			</div>
		</GlassContainer>
	);
}

function CodeBlock({
	title,
	description,
	code,
	noData,
}: {
	title: string;
	description?: string;
	code?: string;
	noData?: string;
}) {
	return (
		<GlassContainer rounded="xl" shadow="sm" className="flex flex-col h-full">
			<div className="p-5 border-b dark:border-white/[0.08] border-gray-200">
				<h3 className="text-sm font-medium dark:text-white text-gray-900">
					{title}
				</h3>
				{description && (
					<p className="text-xs dark:text-gray-500 text-gray-500 mt-1">
						{description}
					</p>
				)}
			</div>
			<div className="p-5 overflow-auto flex-1 dark:bg-black/20 bg-gray-50/50">
				{code ? (
					<pre className="font-mono text-xs leading-relaxed dark:text-gray-300 text-gray-700 whitespace-pre-wrap">
						{code}
					</pre>
				) : (
					<span className="text-sm dark:text-gray-500 text-gray-500">
						{noData || "No data"}
					</span>
				)}
			</div>
		</GlassContainer>
	);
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

	const { data: relatedLogsData, isLoading: relatedLogsLoading } = api.useQuery(
		"get",
		"/projects/{id}/live-logs",
		{
			params: {
				path: { id: projectId },
				query: {
					limit: "100",
					traceId: executionId,
				},
			},
		},
		{
			enabled: true,
			refetchInterval: (query) => {
				const executionStatus = data?.execution?.status;
				if (
					executionStatus === "PENDING" ||
					executionStatus === "RUNNING" ||
					query.state.data === undefined
				) {
					return 2000;
				}
				return false;
			},
		},
	);

	if (isLoading) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-6 pt-6">
					<div className="flex items-center justify-center py-16">
						<Loader2 className="h-8 w-8 animate-spin dark:text-gray-400 text-gray-500" />
					</div>
				</div>
			</div>
		);
	}

	if (error || !data) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-6 pt-6">
					<div className="flex items-center justify-center py-16 dark:text-gray-500 text-gray-500">
						Failed to load execution details
					</div>
				</div>
			</div>
		);
	}

	const { execution, steps } = data;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-6 pt-6">
				{/* Back Button */}
				<Link
					href={`/dashboard/${orgId}/${projectId}/workflows`}
					className="flex items-center text-sm dark:text-gray-400 text-gray-500 dark:hover:text-white hover:text-gray-900 transition-colors mb-2"
				>
					<ChevronLeft className="w-4 h-4 mr-1" />
					Back to Workflows
				</Link>

				{/* Header */}
				<div className="flex items-center justify-between">
					<div>
						<h1 className="text-3xl font-bold dark:text-white text-gray-900 mb-2">
							Execution Details
						</h1>
						<div className="text-sm dark:text-gray-500 text-gray-500">
							{execution.workflowName}
						</div>
					</div>
					<ExecutionStatusBadge status={execution.status} />
				</div>

				{/* Metrics Grid */}
				<div className="grid grid-cols-1 md:grid-cols-3 gap-4">
					<MetricCard
						label="Duration"
						value={formatDuration(execution.durationMs)}
					/>
					<MetricCard
						label="Started"
						value={
							execution.startedAt ? (
								<Time timestamp={execution.startedAt} />
							) : (
								"Not started"
							)
						}
					/>
					<MetricCard
						label="Completed"
						value={
							execution.completedAt ? (
								<Time timestamp={execution.completedAt} />
							) : (
								"In progress"
							)
						}
					/>
				</div>

				{/* Error Message */}
				{execution.errorMessage && (
					<GlassContainer
						rounded="xl"
						shadow="sm"
						className="p-4 border-red-200 dark:border-red-500/20 bg-red-50 dark:bg-red-500/10"
					>
						<h3 className="text-sm font-medium text-red-600 dark:text-red-400 mb-2">
							Error
						</h3>
						<pre className="text-sm font-mono text-red-600 dark:text-red-400 whitespace-pre-wrap">
							{execution.errorMessage}
						</pre>
					</GlassContainer>
				)}

				{/* Input/Output Grid */}
				<div className="grid grid-cols-1 md:grid-cols-2 gap-4 h-80">
					<CodeBlock
						title="Input"
						description="Data passed to the workflow"
						code={
							execution.input
								? JSON.stringify(execution.input, null, 2)
								: undefined
						}
						noData="No input"
					/>
					<CodeBlock
						title="Output"
						description="Result from the workflow"
						code={
							execution.output
								? JSON.stringify(execution.output, null, 2)
								: undefined
						}
						noData="No output yet"
					/>
				</div>

				{/* Timeline Section */}
				<GlassContainer rounded="2xl" shadow="lg" className="p-6">
					<div className="mb-6">
						<h2 className="text-lg font-semibold dark:text-white text-gray-900 mb-1">
							Step Execution Timeline
						</h2>
						<p className="text-sm dark:text-gray-500 text-gray-500">
							{steps.length} step{steps.length !== 1 ? "s" : ""} in this
							execution
						</p>
					</div>
					<StepTimeline steps={steps} />
				</GlassContainer>

				<GlassContainer rounded="2xl" shadow="lg" className="p-6">
					<div className="mb-6">
						<h2 className="text-lg font-semibold dark:text-white text-gray-900 mb-1">
							Related Logs
						</h2>
						<p className="text-sm dark:text-gray-500 text-gray-500">
							Runtime logs correlated to this execution via trace ID{" "}
							<code>{executionId}</code>
						</p>
					</div>
					<LogsViewer
						logs={(relatedLogsData?.logs ?? []) as LogEntry[]}
						isLoading={relatedLogsLoading}
						autoScroll={
							execution.status === "PENDING" || execution.status === "RUNNING"
						}
						emptyMessage="No workflow logs captured for this execution yet."
						className="h-[320px]"
						summaryFields={[requestUrlField, makeTraceIdField(() => {})]}
						showHeader={false}
					/>
				</GlassContainer>
			</div>
		</div>
	);
}
