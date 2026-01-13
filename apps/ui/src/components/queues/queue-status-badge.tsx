"use client";

import {
	AlertCircle,
	CheckCircle2,
	Clock,
	Loader2,
	XCircle,
} from "lucide-react";

import { Badge } from "@/lib/components/badge";

interface QueueStatusBadgeProps {
	status: string;
}

export function QueueStatusBadge({ status }: QueueStatusBadgeProps) {
	switch (status) {
		case "PENDING":
			return (
				<Badge variant="outline" className="gap-1">
					<Clock className="h-3 w-3" />
					Pending
				</Badge>
			);
		case "PROCESSING":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-blue-500 text-blue-500"
				>
					<Loader2 className="h-3 w-3 animate-spin" />
					Processing
				</Badge>
			);
		case "ACKNOWLEDGED":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-green-500 text-green-500"
				>
					<CheckCircle2 className="h-3 w-3" />
					Acknowledged
				</Badge>
			);
		case "FAILED":
			return (
				<Badge variant="outline" className="gap-1 border-red-500 text-red-500">
					<XCircle className="h-3 w-3" />
					Failed
				</Badge>
			);
		case "DEAD_LETTER":
			return (
				<Badge
					variant="outline"
					className="gap-1 border-orange-500 text-orange-500"
				>
					<AlertCircle className="h-3 w-3" />
					Dead Letter
				</Badge>
			);
		default:
			return <Badge variant="outline">{status}</Badge>;
	}
}
