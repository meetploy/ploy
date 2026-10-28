import type { paths } from "@/lib/api/v1";

export type ErrorIssue =
	paths["/projects/{id}/errors/issues"]["get"]["responses"]["200"]["content"]["application/json"]["issues"][number];

export type ErrorIssueEvent = ErrorIssue["events"][number];

export type ErrorIssueFilter = "all" | "uncaught" | "console";

export type ErrorIssueSort = "lastSeen" | "count";

/** `TypeError: message`, or just the message for a plain error log. */
export function issueTitle(issue: Pick<ErrorIssue, "type" | "value">): string {
	return issue.type ?? issue.value;
}

export function issueSubtitle(
	issue: Pick<ErrorIssue, "type" | "value">,
): string | null {
	return issue.type ? issue.value : null;
}

export function runtimeLogsHref(
	logsPath: string,
	event: Pick<ErrorIssueEvent, "deploymentId" | "traceId">,
): string {
	const params = new URLSearchParams({ deployment: event.deploymentId });
	if (event.traceId) {
		params.set("trace", event.traceId);
	}
	params.set("live", "0");
	return `${logsPath}?${params.toString()}`;
}
