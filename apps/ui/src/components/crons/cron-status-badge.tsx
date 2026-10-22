"use client";

import { CheckCircle2, Clock, Loader2, XCircle } from "lucide-react";

import { Tag } from "@meetploy/storybook";

import type { ReactNode } from "react";

interface StatusConfig {
	variant: "default" | "success" | "error" | "blue";
	icon: ReactNode;
	label: string;
}

const statusConfigs: Record<string, StatusConfig> = {
	pending: {
		variant: "default",
		icon: <Clock />,
		label: "Pending",
	},
	running: {
		variant: "blue",
		icon: <Loader2 className="animate-spin" />,
		label: "Running",
	},
	completed: {
		variant: "success",
		icon: <CheckCircle2 />,
		label: "Completed",
	},
	failed: {
		variant: "error",
		icon: <XCircle />,
		label: "Failed",
	},
};

export function CronStatusBadge({ status }: { status: string }) {
	const config = statusConfigs[status.toLowerCase()];
	if (!config) {
		return <Tag variant="default">{status}</Tag>;
	}
	return (
		<Tag variant={config.variant} icon={config.icon}>
			{config.label}
		</Tag>
	);
}
