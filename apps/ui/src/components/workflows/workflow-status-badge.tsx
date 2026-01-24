"use client";

import { Ban, CheckCircle2, Clock, Loader2, XCircle } from "lucide-react";

import { Tag } from "@meetploy/storybook";

interface ExecutionStatusBadgeProps {
	status: string;
}

export function ExecutionStatusBadge({ status }: ExecutionStatusBadgeProps) {
	switch (status) {
		case "PENDING":
			return (
				<Tag variant="default" icon={<Clock />}>
					Pending
				</Tag>
			);
		case "RUNNING":
			return (
				<Tag variant="blue" icon={<Loader2 className="animate-spin" />}>
					Running
				</Tag>
			);
		case "COMPLETED":
			return (
				<Tag variant="success" icon={<CheckCircle2 />}>
					Completed
				</Tag>
			);
		case "FAILED":
			return (
				<Tag variant="error" icon={<XCircle />}>
					Failed
				</Tag>
			);
		case "CANCELLED":
			return (
				<Tag variant="default" icon={<Ban />}>
					Cancelled
				</Tag>
			);
		default:
			return <Tag variant="default">{status}</Tag>;
	}
}

export function StepStatusBadge({ status }: { status: string }) {
	switch (status) {
		case "PENDING":
			return (
				<Tag variant="default" icon={<Clock />}>
					Pending
				</Tag>
			);
		case "RUNNING":
			return (
				<Tag variant="blue" icon={<Loader2 className="animate-spin" />}>
					Running
				</Tag>
			);
		case "COMPLETED":
			return (
				<Tag variant="success" icon={<CheckCircle2 />}>
					Completed
				</Tag>
			);
		case "FAILED":
			return (
				<Tag variant="error" icon={<XCircle />}>
					Failed
				</Tag>
			);
		default:
			return <Tag variant="default">{status}</Tag>;
	}
}
