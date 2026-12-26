import type { paths } from "@/lib/api/v1";

export type FailureCauseCounts =
	paths["/projects/{id}/errors"]["get"]["responses"]["200"]["content"]["application/json"]["summary"]["causes"];

export type FailureCause = keyof FailureCauseCounts;

export interface FailureCauseInfo {
	label: string;
	description: string;
	color: string;
}

export const FAILURE_CAUSES: Record<FailureCause, FailureCauseInfo> = {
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
	limit: {
		label: "CPU or memory limit",
		description:
			"Stopped for using more CPU time or memory than allowed, of requests that were only counted",
		color: "#fb923c",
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
		label: "Unknown cause",
		description: "Of requests that were only counted",
		color: "#94a3b8",
	},
};

const ONLY_COUNTED: readonly FailureCause[] = ["limit", "unknown"];

/**
 * The causes to list, in order. With request logs off, some are not known
 * (null). The causes of requests that were only counted are listed if they are
 * off, or if some of these requests are still in the period.
 */
export function shownFailureCauses(
	causes: FailureCauseCounts | undefined,
): FailureCause[] {
	const off = causes?.cpuLimit === null;
	return (Object.keys(FAILURE_CAUSES) as FailureCause[]).filter((cause) =>
		ONLY_COUNTED.includes(cause)
			? off || (causes?.[cause] ?? 0) > 0
			: causes?.[cause] !== null,
	);
}
