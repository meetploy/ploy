import {
	REQUEST_FAILURE_CAUSES,
	type RequestFailureCause,
} from "@meetploy/shared";

export interface FailureCauseInfo {
	label: string;
	description: string;
	color: string;
}

type ShownCause = RequestFailureCause | "unknown";

export const FAILURE_CAUSES: Record<ShownCause, FailureCauseInfo> = {
	cpuLimit: {
		label: "CPU limit exceeded",
		description:
			"Stopped for using more CPU time than the plan allows, per request or while starting up",
		color: "#f97316",
	},
	memoryLimit: {
		label: "Memory limit exceeded",
		description: "Stopped for using more memory than allowed",
		color: "#a855f7",
	},
	exception: {
		label: "Uncaught exception",
		description: "The code threw an error it did not handle",
		color: "#ef4444",
	},
	timeout: {
		label: "Timeout or disconnect",
		description:
			"Canceled, the client disconnected mid-response, or the request timed out (504)",
		color: "#eab308",
	},
	application: {
		label: "Application 5xx",
		description: "The app answered with a 5xx status itself",
		color: "#ec4899",
	},
	platform: {
		label: "Platform error",
		description: "An internal Ploy error, not caused by the app",
		color: "#64748b",
	},
	unknown: {
		label: "Unknown",
		description: "A 5xx response while request logs were off",
		color: "#94a3b8",
	},
};

/** The causes to list. "Unknown" only if there is such a failure. */
export function shownCauses(
	counts: Partial<Record<ShownCause, number>>[],
): ShownCause[] {
	return counts.some(({ unknown }) => unknown)
		? [...REQUEST_FAILURE_CAUSES, "unknown"]
		: [...REQUEST_FAILURE_CAUSES];
}
