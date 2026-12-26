"use client";

import {
	ChevronLeft,
	ChevronsDownUp,
	ChevronsUpDown,
	Loader2,
} from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";

import { StepTimeline } from "@/app/dashboard/[orgId]/[projectId]/workflows/_components/step-timeline";
import {
	LogsViewer,
	makeTraceIdField,
	requestUrlField,
	type LogEntry,
} from "@/components/logs-viewer";
import { RequestLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
import { OFF_FOR_PROJECT } from "@/components/request-logs/request-logs-off-notice";
import { ExecutionStatusBadge, runDuration } from "@/components/workflows";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { Button, GlassContainer, Time } from "@meetploy/storybook";

import type { ReactNode } from "react";

function hasValue(value: unknown): boolean {
	return value !== null && value !== undefined;
}

function getIoSectionIds(
	execution: {
		input?: unknown;
		output?: unknown;
	} | null,
	steps: Array<{
		id: string;
		input?: unknown;
		output?: unknown;
	}>,
): string[] {
	const ids: string[] = [];

	if (execution && hasValue(execution.input)) {
		ids.push("execution-input");
	}

	if (execution && hasValue(execution.output)) {
		ids.push("execution-output");
	}

	for (const step of steps) {
		if (hasValue(step.input)) {
			ids.push(`${step.id}-input`);
		}
		if (hasValue(step.output)) {
			ids.push(`${step.id}-output`);
		}
	}

	return ids;
}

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
	id,
	title,
	description,
	code,
	noData,
	isOpen,
	onToggle,
}: {
	id: string;
	title: string;
	description?: string;
	code?: string;
	noData?: string;
	isOpen: boolean;
	onToggle: (id: string, isOpen: boolean) => void;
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
					<details
						open={isOpen}
						onToggle={(event) => {
							onToggle(id, event.currentTarget.open);
						}}
					>
						<summary className="cursor-pointer text-xs dark:text-gray-500 text-gray-500 dark:hover:text-white hover:text-gray-900">
							{title === "Input"
								? "View execution input"
								: "View execution output"}
						</summary>
						<pre className="mt-3 font-mono text-xs leading-relaxed dark:text-gray-300 text-gray-700 whitespace-pre-wrap">
							{code}
						</pre>
					</details>
				) : (
					<span className="text-sm dark:text-gray-500 text-gray-500">
						{noData ?? "No data"}
					</span>
				)}
			</div>
		</GlassContainer>
	);
}

export default function ExecutionDetailPage() {
	const api = useApi();
	const off = useDashboardContext().selectedProject?.requestLogs === "off";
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
				const status = query.state.data?.execution.status;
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
				const executionStatus = data?.execution.status;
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

	const execution = data?.execution ?? null;
	const steps = data?.steps ?? [];
	const ioSectionIds = getIoSectionIds(execution, steps);
	const [openIoSectionIds, setOpenIoSectionIds] = useState<Set<string>>(
		() => new Set(),
	);
	const allIoExpanded =
		ioSectionIds.length > 0 &&
		ioSectionIds.every((id) => openIoSectionIds.has(id));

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

	if (error || !data || execution === null) {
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

	function handleToggleIoSection(id: string, isOpen: boolean) {
		setOpenIoSectionIds((current) => {
			const next = new Set(current);
			if (isOpen) {
				next.add(id);
			} else {
				next.delete(id);
			}
			return next;
		});
	}

	function handleToggleAllIo() {
		setOpenIoSectionIds(() =>
			allIoExpanded ? new Set() : new Set(ioSectionIds),
		);
	}

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-6 pt-6">
				{/* Back Button */}
				<Link
					prefetch={true}
					href={`/dashboard/${orgId}/${projectId}/workflows`}
					className="flex items-center text-sm dark:text-gray-400 text-gray-500 dark:hover:text-white hover:text-gray-900 transition-colors mb-2"
				>
					<ChevronLeft className="w-4 h-4 mr-1" />
					Back to Workflows
				</Link>

				{/* Header */}
				<div className="flex items-start justify-between gap-4">
					<div>
						<h1 className="text-3xl font-bold dark:text-white text-gray-900 mb-2">
							Execution Details
						</h1>
						<div className="text-sm dark:text-gray-500 text-gray-500">
							{execution.workflowName}
						</div>
					</div>
					<div className="flex items-center gap-3">
						{ioSectionIds.length > 0 && (
							<Button variant="ghost" size="sm" onClick={handleToggleAllIo}>
								{allIoExpanded ? (
									<ChevronsDownUp className="h-4 w-4" />
								) : (
									<ChevronsUpDown className="h-4 w-4" />
								)}
								{allIoExpanded ? "Collapse All I/O" : "Expand All I/O"}
							</Button>
						)}
						<ExecutionStatusBadge status={execution.status} />
					</div>
				</div>

				{/* Metrics Grid */}
				<RequestLogsOffNote place="runLogs" />

				<div className="grid grid-cols-1 md:grid-cols-3 gap-4">
					<MetricCard label="Duration" value={runDuration(execution)} />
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
						id="execution-input"
						title="Input"
						description="Data passed to the workflow"
						code={
							execution.input
								? JSON.stringify(execution.input, null, 2)
								: undefined
						}
						noData="No input"
						isOpen={openIoSectionIds.has("execution-input")}
						onToggle={handleToggleIoSection}
					/>
					<CodeBlock
						id="execution-output"
						title="Output"
						description="Result from the workflow"
						code={
							execution.output
								? JSON.stringify(execution.output, null, 2)
								: undefined
						}
						noData="No output yet"
						isOpen={openIoSectionIds.has("execution-output")}
						onToggle={handleToggleIoSection}
					/>
				</div>

				{/* Timeline Section */}
				<GlassContainer rounded="2xl" shadow="lg" className="p-6">
					<div className="mb-6">
						<div>
							<h2 className="text-lg font-semibold dark:text-white text-gray-900 mb-1">
								Step Execution Timeline
							</h2>
							<p className="text-sm dark:text-gray-500 text-gray-500">
								{steps.length} step{steps.length !== 1 ? "s" : ""} in this
								execution
							</p>
						</div>
					</div>
					<StepTimeline
						steps={steps}
						openIoSectionIds={openIoSectionIds}
						onToggleIoSection={handleToggleIoSection}
					/>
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
						emptyMessage={
							off
								? OFF_FOR_PROJECT
								: "No workflow logs captured for this execution yet."
						}
						className="h-[320px]"
						summaryFields={[requestUrlField, makeTraceIdField(() => {})]}
						showHeader={false}
					/>
				</GlassContainer>
			</div>
		</div>
	);
}
