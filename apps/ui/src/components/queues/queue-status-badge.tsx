"use client";

import {
	AlertCircle,
	CheckCircle2,
	Clock,
	Loader2,
	XCircle,
} from "lucide-react";

import { Tag } from "@meetploy/storybook";

interface QueueStatusBadgeProps {
	status: string;
}

export function QueueStatusBadge({ status }: QueueStatusBadgeProps) {
	switch (status) {
		case "PENDING":
			return (
				<Tag variant="default" icon={<Clock />}>
					Pending
				</Tag>
			);
		case "PROCESSING":
			return (
				<Tag variant="blue" icon={<Loader2 className="animate-spin" />}>
					Processing
				</Tag>
			);
		case "ACKNOWLEDGED":
			return (
				<Tag variant="success" icon={<CheckCircle2 />}>
					Acknowledged
				</Tag>
			);
		case "FAILED":
			return (
				<Tag variant="error" icon={<XCircle />}>
					Failed
				</Tag>
			);
		case "DEAD_LETTER":
			return (
				<Tag variant="orange" icon={<AlertCircle />}>
					Dead Letter
				</Tag>
			);
		default:
			return <Tag variant="default">{status}</Tag>;
	}
}
