"use client";

import { Loader2, Moon, Play, Square, Trash2 } from "lucide-react";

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
	running: {
		variant: "success",
		icon: <Play className="h-3 w-3" />,
		label: "Running",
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

export function SandboxStatusBadge({ status }: { status: string }) {
	const config = STATUS_CONFIGS[status];
	if (!config) {
		return <Tag>{status}</Tag>;
	}
	return (
		<Tag variant={config.variant} icon={config.icon}>
			{config.label}
		</Tag>
	);
}
