"use client";

import { ChevronLeft, Loader2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";

import { CronStatusBadge } from "@/components/crons";
import {
	LogsViewer,
	makeTraceIdField,
	requestUrlField,
	type LogEntry,
} from "@/components/logs-viewer";
import { RequestLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
import { OFF_FOR_PROJECT } from "@/components/request-logs/request-logs-off-notice";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import {
	formatDuration,
	GlassContainer,
	prettyPrintEmbeddedJson,
	Time,
} from "@meetploy/storybook";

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

export default function CronExecutionDetailPage() {
	const api = useApi();
	const off = useDashboardContext().selectedProject?.requestLogs === "off";
	const params = useParams();
	const orgId = params.orgId as string;
	const projectId = params.projectId as string;
	const bindingId = params.bindingId as string;
	const executionId = params.executionId as string;

	const { data, isLoading, error } = api.useQuery(
		"get",
		"/projects/{id}/crons/{bindingId}/executions/{executionId}",
		{
			params: {
				path: { id: projectId, bindingId, executionId },
			},
		},
		{
			refetchInterval: (query) => {
				const status = query.state.data?.execution.status;
				if (status === "pending" || status === "running") {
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
				const status = data?.execution.status;
				if (
					status === "pending" ||
					status === "running" ||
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

	const { execution, binding } = data;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-6 pt-6">
				<Link
					prefetch={true}
					href={`/dashboard/${orgId}/${projectId}/crons`}
					className="flex items-center text-sm dark:text-gray-400 text-gray-500 dark:hover:text-white hover:text-gray-900 transition-colors mb-2"
				>
					<ChevronLeft className="w-4 h-4 mr-1" />
					Back to Crons
				</Link>

				<div className="flex items-start justify-between gap-4">
					<div>
						<h1 className="text-3xl font-bold dark:text-white text-gray-900 mb-2">
							Cron Execution
						</h1>
						<div className="text-sm dark:text-gray-500 text-gray-500">
							{binding.bindingName} —{" "}
							<code className="font-mono">{execution.cronExpression}</code>
						</div>
					</div>
					<CronStatusBadge status={execution.status} />
				</div>

				<RequestLogsOffNote place="runLogs" />

				<div className="grid grid-cols-1 md:grid-cols-3 gap-4">
					<MetricCard
						label="Duration"
						value={formatDuration(execution.durationMs)}
					/>
					<MetricCard
						label="Triggered"
						value={<Time timestamp={execution.triggeredAt} />}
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

				{execution.errorMessage && (
					<GlassContainer
						rounded="xl"
						shadow="sm"
						className="p-4 border-red-200 dark:border-red-500/20 bg-red-50 dark:bg-red-500/10"
					>
						<h3 className="text-sm font-medium text-red-600 dark:text-red-400 mb-2">
							Error
						</h3>
						<pre className="text-sm font-mono text-red-600 dark:text-red-400 whitespace-pre-wrap break-all">
							{prettyPrintEmbeddedJson(execution.errorMessage)}
						</pre>
					</GlassContainer>
				)}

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
							execution.status === "pending" || execution.status === "running"
						}
						emptyMessage={
							off
								? OFF_FOR_PROJECT
								: "No cron logs captured for this execution yet."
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
