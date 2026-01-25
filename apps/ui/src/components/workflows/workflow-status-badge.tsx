"use client";

import { Ban, CheckCircle2, Clock, Loader2, XCircle } from "lucide-react";

import { Tag } from "@meetploy/storybook";

import type { ReactNode } from "react";

interface StatusConfig {
	variant:
		| "default"
		| "success"
		| "error"
		| "warning"
		| "purple"
		| "blue"
		| "orange"
		| "emerald";
	icon: ReactNode;
	label: string;
}

const statusConfigs: Record<string, StatusConfig> = {
	PENDING: {
		variant: "default",
		icon: <Clock />,
		label: "Pending",
	},
	RUNNING: {
		variant: "blue",
		icon: <Loader2 className="animate-spin" />,
		label: "Running",
	},
	COMPLETED: {
		variant: "success",
		icon: <CheckCircle2 />,
		label: "Completed",
	},
	FAILED: {
		variant: "error",
		icon: <XCircle />,
		label: "Failed",
	},
	CANCELLED: {
		variant: "default",
		icon: <Ban />,
		label: "Cancelled",
	},
};

interface StatusBadgeProps {
	status: string;
}

export function ExecutionStatusBadge({ status }: StatusBadgeProps) {
	const config = statusConfigs[status];
	if (!config) {
		return <Tag variant="default">{status}</Tag>;
	}
	return (
		<Tag variant={config.variant} icon={config.icon}>
			{config.label}
		</Tag>
	);
}

export function StepStatusBadge({ status }: StatusBadgeProps) {
	const config = statusConfigs[status];
	if (!config) {
		return <Tag variant="default">{status}</Tag>;
	}
	return (
		<Tag variant={config.variant} icon={config.icon}>
			{config.label}
		</Tag>
	);
}
