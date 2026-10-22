"use client";

import { Activity, Loader2, Moon, Pause, Square, Trash2 } from "lucide-react";

import { Tag } from "@meetploy/storybook";

import type { ReactNode } from "react";

interface StatusConfig {
	variant: "default" | "success" | "error" | "warning" | "blue";
	icon: ReactNode;
	label: string;
}

const STATUS_CONFIGS: Record<string, StatusConfig> = {
	provisioning: {
		variant: "blue",
		icon: <Loader2 className="h-3 w-3 animate-spin" />,
		label: "Provisioning",
	},
	// A "running" sandbox is shown as Active or Idle based on `active` (a true
	// command-in-flight signal from the control plane, not a guess).
	active: {
		variant: "success",
		icon: <Activity className="h-3 w-3" />,
		label: "Active",
	},
	idle: {
		variant: "default",
		icon: <Pause className="h-3 w-3" />,
		label: "Idle",
	},
	sleeping: {
		variant: "warning",
		icon: <Moon className="h-3 w-3" />,
		label: "Sleeping",
	},
	stopped: {
		variant: "default",
		icon: <Square className="h-3 w-3" />,
		label: "Stopped",
	},
	destroyed: {
		variant: "error",
		icon: <Trash2 className="h-3 w-3" />,
		label: "Destroyed",
	},
};

export function SandboxStatusBadge({
	status,
	active,
}: {
	status: string;
	active: boolean;
}) {
	const key = status === "running" ? (active ? "active" : "idle") : status;
	const config = STATUS_CONFIGS[key];
	if (!config) {
		return <Tag>{status}</Tag>;
	}
	return (
		<Tag variant={config.variant} icon={config.icon}>
			{config.label}
		</Tag>
	);
}
