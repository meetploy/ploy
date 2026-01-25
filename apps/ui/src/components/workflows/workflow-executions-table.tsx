"use client";

import { ChevronRight, Loader2 } from "lucide-react";
import Link from "next/link";

import { GlassContainer } from "@meetploy/storybook";

import { ExecutionStatusBadge } from "./workflow-status-badge";

export interface WorkflowExecution {
	id: string;
	workflowId: string;
	workflowName: string;
	sourceProjectId?: string | null;
	status: string;
	startedAt: string | null;
	completedAt: string | null;
	durationMs: number | null;
	stepsCount: number;
	stepsCompleted: number;
	errorMessage: string | null;
	createdAt: string;
}

interface WorkflowExecutionsTableProps {
	executions: WorkflowExecution[] | undefined;
	isLoading: boolean;
	orgId: string;
	projectId?: string;
	workflowId: string;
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

export function WorkflowExecutionsTable({
	executions,
	isLoading,
	orgId,
	projectId,
	workflowId,
}: WorkflowExecutionsTableProps) {
	const getExecutionLink = (execution: WorkflowExecution) => {
		const effectiveProjectId = projectId || execution.sourceProjectId;
		if (!effectiveProjectId) {
			return null;
		}
		return `/dashboard/${orgId}/${effectiveProjectId}/workflows/${workflowId}/${execution.id}`;
	};

	return (
		<GlassContainer rounded="2xl" shadow="lg" className="p-6">
			<div className="mb-6">
				<h2 className="text-lg font-semibold dark:text-white text-gray-900 mb-1">
					Recent Executions
				</h2>
				<p className="text-sm dark:text-gray-500 text-gray-500">
					Workflow executions (auto-refreshes every 5 seconds)
				</p>
			</div>

			{isLoading ? (
				<div className="flex items-center justify-center py-8">
					<Loader2 className="h-6 w-6 animate-spin dark:text-gray-400 text-gray-500" />
				</div>
			) : !executions?.length ? (
				<div className="flex items-center justify-center py-8 dark:text-gray-500 text-gray-500">
					No executions for this workflow
				</div>
			) : (
				<div className="overflow-x-auto">
					<table className="w-full text-left border-collapse">
						<thead>
							<tr className="border-b dark:border-white/[0.08] border-gray-200">
								<th className="py-4 px-4 text-sm font-medium dark:text-white text-gray-900 w-1/6">
									ID
								</th>
								<th className="py-4 px-4 text-sm font-medium dark:text-white text-gray-900 w-1/6">
									Status
								</th>
								<th className="py-4 px-4 text-sm font-medium dark:text-white text-gray-900 w-1/6">
									Steps
								</th>
								<th className="py-4 px-4 text-sm font-medium dark:text-white text-gray-900 w-1/6">
									Duration
								</th>
								<th className="py-4 px-4 text-sm font-medium dark:text-white text-gray-900 w-1/4">
									Started
								</th>
								<th className="py-4 px-4 text-sm font-medium dark:text-white text-gray-900 w-24" />
							</tr>
						</thead>
						<tbody className="divide-y dark:divide-white/[0.08] divide-gray-200">
							{executions.map((execution) => {
								const link = getExecutionLink(execution);
								return (
									<tr
										key={execution.id}
										className="group dark:hover:bg-white/[0.02] hover:bg-gray-50/50 transition-colors"
									>
										<td className="py-4 px-4 text-sm font-mono dark:text-gray-300 text-gray-600">
											{execution.id.slice(0, 8)}...
										</td>
										<td className="py-4 px-4">
											<ExecutionStatusBadge status={execution.status} />
										</td>
										<td className="py-4 px-4 text-sm dark:text-gray-300 text-gray-600">
											{execution.stepsCompleted}/{execution.stepsCount}
										</td>
										<td className="py-4 px-4 text-sm dark:text-gray-300 text-gray-600">
											{formatDuration(execution.durationMs)}
										</td>
										<td className="py-4 px-4 text-sm dark:text-gray-300 text-gray-600">
											{execution.startedAt
												? new Date(execution.startedAt).toLocaleString()
												: "-"}
										</td>
										<td className="py-4 px-4 text-right">
											{link ? (
												<Link
													href={link}
													className="inline-flex items-center text-sm font-medium dark:text-gray-400 text-gray-500 dark:hover:text-white hover:text-gray-900 transition-colors"
												>
													View
													<ChevronRight className="w-4 h-4 ml-1" />
												</Link>
											) : (
												<span className="text-sm dark:text-gray-500 text-gray-400">
													-
												</span>
											)}
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
		</GlassContainer>
	);
}
