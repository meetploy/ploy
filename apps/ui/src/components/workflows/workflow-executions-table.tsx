"use client";

import { ChevronRight, Loader2 } from "lucide-react";
import Link from "next/link";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";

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
		<Card>
			<CardHeader>
				<CardTitle>Recent Executions</CardTitle>
				<CardDescription>
					Workflow executions (auto-refreshes every 5 seconds)
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<div className="flex items-center justify-center py-8">
						<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
					</div>
				) : !executions?.length ? (
					<div className="flex items-center justify-center py-8 text-muted-foreground">
						No executions for this workflow
					</div>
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
							{executions.map((execution) => {
								const link = getExecutionLink(execution);
								return (
									<TableRow key={execution.id}>
										<TableCell className="font-mono text-xs">
											{execution.id.slice(0, 8)}...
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
										<TableCell className="text-xs text-muted-foreground">
											{execution.startedAt
												? new Date(execution.startedAt).toLocaleString()
												: "-"}
										</TableCell>
										<TableCell>
											{link ? (
												<Link
													href={link}
													className="flex items-center text-sm text-primary hover:underline"
												>
													View
													<ChevronRight className="h-4 w-4" />
												</Link>
											) : (
												<span className="text-sm text-muted-foreground">-</span>
											)}
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				)}
			</CardContent>
		</Card>
	);
}
