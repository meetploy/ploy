import {
	Activity,
	AlertCircle,
	Ban,
	CheckCircle2,
	Clock,
	Loader2,
	Moon,
	Pause,
	Square,
	Trash2,
	XCircle,
} from "lucide-react";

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

const executionStatusConfigs: Record<string, StatusConfig> = {
	PENDING: {
		variant: "default",
		icon: <Clock className="h-3 w-3" />,
		label: "Pending",
	},
	RUNNING: {
		variant: "blue",
		icon: <Loader2 className="h-3 w-3 animate-spin" />,
		label: "Running",
	},
	COMPLETED: {
		variant: "success",
		icon: <CheckCircle2 className="h-3 w-3" />,
		label: "Completed",
	},
	FAILED: {
		variant: "error",
		icon: <XCircle className="h-3 w-3" />,
		label: "Failed",
	},
	CANCELLED: {
		variant: "default",
		icon: <Ban className="h-3 w-3" />,
		label: "Cancelled",
	},
};

const queueStatusConfigs: Record<string, StatusConfig> = {
	PENDING: {
		variant: "default",
		icon: <Clock className="h-3 w-3" />,
		label: "Pending",
	},
	PROCESSING: {
		variant: "blue",
		icon: <Loader2 className="h-3 w-3 animate-spin" />,
		label: "Processing",
	},
	ACKNOWLEDGED: {
		variant: "success",
		icon: <CheckCircle2 className="h-3 w-3" />,
		label: "Acknowledged",
	},
	FAILED: {
		variant: "error",
		icon: <XCircle className="h-3 w-3" />,
		label: "Failed",
	},
	DEAD_LETTER: {
		variant: "orange",
		icon: <AlertCircle className="h-3 w-3" />,
		label: "Dead Letter",
	},
};

interface StatusBadgeProps {
	status: string;
}

export function ExecutionStatusBadge({ status }: StatusBadgeProps) {
	const config = executionStatusConfigs[status];
	if (!config) {
		return <Tag>{status}</Tag>;
	}
	return (
		<Tag variant={config.variant} icon={config.icon}>
			{config.label}
		</Tag>
	);
}

const timerStatusConfigs: Record<string, StatusConfig> = {
	PENDING: {
		variant: "default",
		icon: <Clock className="h-3 w-3" />,
		label: "Pending",
	},
	FIRED: {
		variant: "success",
		icon: <CheckCircle2 className="h-3 w-3" />,
		label: "Fired",
	},
	COMPLETED: {
		variant: "success",
		icon: <CheckCircle2 className="h-3 w-3" />,
		label: "Completed",
	},
	FAILED: {
		variant: "error",
		icon: <XCircle className="h-3 w-3" />,
		label: "Failed",
	},
};

export function TimerStatusBadge({ status }: StatusBadgeProps) {
	const config = timerStatusConfigs[status];
	if (!config) {
		return <Tag>{status}</Tag>;
	}
	return (
		<Tag variant={config.variant} icon={config.icon}>
			{config.label}
		</Tag>
	);
}

export function QueueStatusBadge({ status }: StatusBadgeProps) {
	const config = queueStatusConfigs[status];
	if (!config) {
		return <Tag>{status}</Tag>;
	}
	return (
		<Tag variant={config.variant} icon={config.icon}>
			{config.label}
		</Tag>
	);
}

const sandboxStatusConfigs: Record<string, StatusConfig> = {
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
	const config = sandboxStatusConfigs[key];
	if (!config) {
		return <Tag>{status}</Tag>;
	}
	return (
		<Tag variant={config.variant} icon={config.icon}>
			{config.label}
		</Tag>
	);
}
