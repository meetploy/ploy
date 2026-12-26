"use client";

import { useParams } from "next/navigation";
import { useState } from "react";

import { RequestLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
import {
	WorkflowExecutionsTable,
	type WorkflowExecution,
} from "@/components/workflows";
import { useApi } from "@/lib/fetch-client";

import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
} from "@meetploy/storybook";

interface WorkflowBinding {
	id: string;
	bindingName: string;
	workflowId: string;
	workflowName: string;
}

interface WorkflowsPageClientProps {
	projectId: string;
	bindings: WorkflowBinding[];
}

const PAGE_SIZE = 20;

// Radix Select does not support empty-string item values — use "all" as the sentinel.
const STATUS_OPTIONS = [
	{ value: "all", label: "All statuses" },
	{ value: "pending", label: "Pending" },
	{ value: "running", label: "Running" },
	{ value: "completed", label: "Completed" },
	{ value: "failed", label: "Failed" },
	{ value: "cancelled", label: "Cancelled" },
];

const SINCE_OPTIONS = [
	{ value: "all", label: "All time" },
	{ value: "1h", label: "Last hour" },
	{ value: "24h", label: "Last 24 hours" },
	{ value: "7d", label: "Last 7 days" },
	{ value: "30d", label: "Last 30 days" },
];

export function WorkflowsPageClient({
	projectId,
	bindings,
}: WorkflowsPageClientProps) {
	const api = useApi();
	const params = useParams();
	const orgId = params.orgId as string;
	const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>(
		bindings[0]?.workflowId || "",
	);
	const [statusFilter, setStatusFilter] = useState<
		"all" | "pending" | "running" | "completed" | "failed" | "cancelled"
	>("all");
	const [sinceFilter, setSinceFilter] = useState("all");
	const [page, setPage] = useState(0);

	const offset = page * PAGE_SIZE;

	const currentBinding = bindings.find(
		(b) => b.workflowId === selectedWorkflowId,
	);

	const { data: executionsData, isLoading: executionsLoading } = api.useQuery(
		"get",
		"/projects/{id}/workflows/{workflowId}/executions",
		{
			params: {
				path: { id: projectId, workflowId: selectedWorkflowId },
				query: {
					limit: String(PAGE_SIZE),
					offset: String(offset),
					...(statusFilter !== "all" ? { status: statusFilter } : {}),
					...(sinceFilter !== "all" ? { since: sinceFilter } : {}),
				},
			},
		},
		{
			enabled: !!selectedWorkflowId,
			refetchInterval: 5000,
		},
	);

	const total = executionsData?.total ?? 0;
	const totalPages = Math.ceil(total / PAGE_SIZE);

	const resetPage = () => {
		setPage(0);
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-8 pt-6">
				{/* Header */}
				<div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
					<div>
						<h1 className="text-3xl font-bold dark:text-white text-gray-900 mb-2">
							Workflows
						</h1>
						{currentBinding && (
							<div className="text-sm dark:text-gray-500 text-gray-500">
								Binding: {currentBinding.bindingName}
							</div>
						)}
					</div>

					{bindings.length >= 1 && (
						<div className="flex items-center gap-3">
							<span className="text-sm dark:text-gray-400 text-gray-500">
								Workflow:
							</span>
							<Select
								value={selectedWorkflowId}
								onValueChange={(v) => {
									setSelectedWorkflowId(v);
									resetPage();
								}}
							>
								<SelectTrigger className="w-auto min-w-[200px] dark:bg-[#1a1a1a] bg-white dark:border-white/[0.08] border-gray-200 dark:hover:bg-white/[0.02] hover:bg-black/[0.02]">
									<div className="flex items-center gap-2">
										<span className="text-sm font-medium dark:text-white text-gray-900">
											{currentBinding?.workflowName || "Select workflow"}
										</span>
										<span className="text-xs dark:text-gray-600 text-gray-400 uppercase tracking-wider">
											({currentBinding?.bindingName || ""})
										</span>
									</div>
								</SelectTrigger>
								<SelectContent>
									{bindings.map((binding) => (
										<SelectItem key={binding.id} value={binding.workflowId}>
											{binding.workflowName}
											<span className="ml-2 text-xs text-muted-foreground">
												({binding.bindingName})
											</span>
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					)}
				</div>

				<RequestLogsOffNote place="workflows" />

				{/* Filters */}
				<div className="flex items-center gap-3 flex-wrap">
					<Select
						value={statusFilter}
						onValueChange={(v) => {
							setStatusFilter(
								v as
									| "all"
									| "pending"
									| "running"
									| "completed"
									| "failed"
									| "cancelled",
							);
							resetPage();
						}}
					>
						<SelectTrigger className="w-[160px] dark:bg-[#1a1a1a] bg-white dark:border-white/[0.08] border-gray-200">
							<span className="text-sm">
								{STATUS_OPTIONS.find((o) => o.value === statusFilter)?.label ??
									"All statuses"}
							</span>
						</SelectTrigger>
						<SelectContent>
							{STATUS_OPTIONS.map((o) => (
								<SelectItem key={o.value} value={o.value}>
									{o.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>

					<Select
						value={sinceFilter}
						onValueChange={(v) => {
							setSinceFilter(v);
							resetPage();
						}}
					>
						<SelectTrigger className="w-[160px] dark:bg-[#1a1a1a] bg-white dark:border-white/[0.08] border-gray-200">
							<span className="text-sm">
								{SINCE_OPTIONS.find((o) => o.value === sinceFilter)?.label ??
									"All time"}
							</span>
						</SelectTrigger>
						<SelectContent>
							{SINCE_OPTIONS.map((o) => (
								<SelectItem key={o.value} value={o.value}>
									{o.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>

					{total > 0 && (
						<span className="text-sm dark:text-gray-500 text-gray-500">
							{total} result{total !== 1 ? "s" : ""}
						</span>
					)}
				</div>

				<WorkflowExecutionsTable
					executions={
						executionsData?.executions as WorkflowExecution[] | undefined
					}
					isLoading={executionsLoading}
					orgId={orgId}
					projectId={projectId}
					workflowId={selectedWorkflowId}
				/>

				{/* Pagination */}
				{totalPages > 1 && (
					<div className="flex items-center justify-between pt-2">
						<button
							className="text-sm px-4 py-2 rounded-lg dark:bg-white/[0.06] bg-gray-100 dark:hover:bg-white/[0.1] hover:bg-gray-200 disabled:opacity-40 transition-colors"
							disabled={page === 0}
							onClick={() => {
								setPage((p) => p - 1);
							}}
						>
							Previous
						</button>
						<span className="text-sm dark:text-gray-500 text-gray-500">
							Page {page + 1} of {totalPages}
						</span>
						<button
							className="text-sm px-4 py-2 rounded-lg dark:bg-white/[0.06] bg-gray-100 dark:hover:bg-white/[0.1] hover:bg-gray-200 disabled:opacity-40 transition-colors"
							disabled={page >= totalPages - 1}
							onClick={() => {
								setPage((p) => p + 1);
							}}
						>
							Next
						</button>
					</div>
				)}
			</div>
		</div>
	);
}
