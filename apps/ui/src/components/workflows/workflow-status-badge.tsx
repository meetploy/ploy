"use client";

import { Ban, CheckCircle2, Clock, Loader2, XCircle } from "lucide-react";

import { Badge } from "@/lib/components/badge";

interface ExecutionStatusBadgeProps {
	status: string;
}

export function ExecutionStatusBadge({ status }: ExecutionStatusBadgeProps) {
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
				<Badge
					variant="outline"
					className="gap-1 border-blue-500 text-blue-500"
				>
					<Loader2 className="h-3 w-3 animate-spin" />
					Running
				</Badge>
			);
		case "COMPLETED":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-green-500 text-green-500"
				>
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
				<Badge
					variant="outline"
					className="gap-1 border-gray-500 text-gray-500"
				>
					<Ban className="h-3 w-3" />
					Cancelled
				</Badge>
			);
		default:
			return <Badge variant="outline">{status}</Badge>;
	}
}

export function StepStatusBadge({ status }: { status: string }) {
	switch (status) {
		case "PENDING":
			return (
				<Badge variant="secondary" className="gap-1 text-xs">
					<Clock className="h-3 w-3" />
					Pending
				</Badge>
			);
		case "RUNNING":
			return (
				<Badge
					variant="secondary"
					className="gap-1 text-xs bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300"
				>
					<Loader2 className="h-3 w-3 animate-spin" />
					Running
				</Badge>
			);
		case "COMPLETED":
			return (
				<Badge
					variant="secondary"
					className="gap-1 text-xs bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300"
				>
					<CheckCircle2 className="h-3 w-3" />
					Completed
				</Badge>
			);
		case "FAILED":
			return (
				<Badge
					variant="secondary"
					className="gap-1 text-xs bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-300"
				>
					<XCircle className="h-3 w-3" />
					Failed
				</Badge>
			);
		default:
			return (
				<Badge variant="secondary" className="text-xs">
					{status}
				</Badge>
			);
	}
}
