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
	// A "running" sandbox is shown as Active or Idle (see isSandboxActive).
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

// A running sandbox counts as active if it ran a command/file op recently;
// otherwise it is idle and will be suspended once it exceeds its sleep window.
const SANDBOX_ACTIVE_WINDOW_MS = 60_000;

export function isSandboxActive(
	status: string,
	lastActiveAt?: string,
): boolean {
	if (status !== "running" || !lastActiveAt) {
		return false;
	}
	return (
		Date.now() - new Date(lastActiveAt).getTime() < SANDBOX_ACTIVE_WINDOW_MS
	);
}

export function SandboxStatusBadge({
	status,
	lastActiveAt,
}: {
	status: string;
	lastActiveAt?: string;
}) {
	const key =
		status === "running"
			? isSandboxActive(status, lastActiveAt)
				? "active"
				: "idle"
			: status;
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
