/**
 * Why a request failed, in the order the Errors page lists them. Each failed
 * request has exactly one cause: the runtime's outcome wins over the status
 * code, because a request the runtime killed answers with a generic 5xx.
 */
export const REQUEST_FAILURE_CAUSES = [
	"cpuLimit",
	"memoryLimit",
	"exception",
	"timeout",
	"application",
	"platform",
] as const;

export type RequestFailureCause = (typeof REQUEST_FAILURE_CAUSES)[number];

/**
 * Runtime outcomes mapped to a cause. `canceled` and
 * `responseStreamDisconnected` mean the client went away or the request was
 * cut off before it finished. The rest of the non-ok outcomes are the
 * platform's, not the deployment's.
 */
export const REQUEST_FAILURE_OUTCOMES: Record<
	Exclude<RequestFailureCause, "application">,
	readonly string[]
> = {
	cpuLimit: ["exceededCpu"],
	memoryLimit: ["exceededMemory"],
	exception: ["exception"],
	timeout: ["canceled", "responseStreamDisconnected"],
	platform: [
		"internalError",
		"killSwitch",
		"daemonDown",
		"scriptNotFound",
		"loadShed",
	],
};

/** Status codes that mean the request timed out upstream. */
export const REQUEST_TIMEOUT_STATUS_CODES: readonly number[] = [504];

/** Cause of a failed request, or null when the request succeeded. */
export function requestFailureCause(request: {
	statusCode: number | null;
	outcome: string | null;
}): RequestFailureCause | null {
	const { statusCode, outcome } = request;
	if (outcome) {
		for (const [cause, outcomes] of Object.entries(REQUEST_FAILURE_OUTCOMES)) {
			if (outcomes.includes(outcome)) {
				return cause as RequestFailureCause;
			}
		}
	}
	if (statusCode === null || statusCode < 500) {
		return null;
	}
	return REQUEST_TIMEOUT_STATUS_CODES.includes(statusCode)
		? "timeout"
		: "application";
}
