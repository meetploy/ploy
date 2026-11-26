import type { StackFrame } from "./error-issues.js";

/**
 * Error alerts: a notification when a project starts throwing an error it has
 * not thrown before. Each issue (see error-issues.ts) alerts once per channel,
 * and each channel sends a limited number of notifications per UTC day.
 */

/** Where an alert is delivered. Only email exists today. */
export const ERROR_ALERT_CHANNEL_TYPES = ["email"] as const;
export type ErrorAlertChannelType = (typeof ERROR_ALERT_CHANNEL_TYPES)[number];

export const DEFAULT_ERROR_ALERT_DAILY_LIMIT = 5;
/** Hard ceiling of notifications per channel and UTC day; not configurable. */
export const MAX_ERROR_ALERT_DAILY_LIMIT = 10;
export const MAX_ERROR_ALERT_IGNORE_RULES = 20;
export const MAX_ERROR_ALERT_PATTERN_LENGTH = 200;
export const MAX_ERROR_ALERT_RECIPIENTS = 20;
/** Text an ignore rule is matched against is cut to this many characters. */
const MAX_MATCHED_CHARS = 4000;

export const ERROR_ALERT_IGNORE_FIELDS = ["message", "stack", "path"] as const;
export type ErrorAlertIgnoreField = (typeof ERROR_ALERT_IGNORE_FIELDS)[number];

/**
 * Suppresses alerts for issues whose `field` contains `pattern`. The pattern
 * is a case-insensitive glob: `*` matches any run of characters and `?` any
 * single one; everything else is literal. Regular expressions are deliberately
 * not supported, so no rule can make matching slow.
 */
export interface ErrorAlertIgnoreRule {
	field: ErrorAlertIgnoreField;
	pattern: string;
}

/**
 * What raised an alerted issue: the app's own code while serving a request,
 * or a failure Ploy records for work that runs outside one. Each non-worker
 * source is an error-level log with `metadata.source` set to its name.
 */
export const ERROR_ALERT_SOURCES = [
	"worker",
	"cron",
	"workflow",
	"queue",
	"email",
	"auth",
	"deploy",
] as const;
export type ErrorAlertSource = (typeof ERROR_ALERT_SOURCES)[number];

export const ERROR_ALERT_SOURCE_LABELS: Record<ErrorAlertSource, string> = {
	worker: "Worker errors",
	cron: "Cron jobs",
	workflow: "Workflows",
	queue: "Queues",
	email: "Inbound email",
	auth: "Auth hooks",
	deploy: "Deploys",
};

/** The source of an issue from its logs' `metadata.source`. */
export function errorAlertSource(source: string | null): ErrorAlertSource {
	return isErrorAlertSource(source) ? source : "worker";
}

function isErrorAlertSource(value: string | null): value is ErrorAlertSource {
	return (ERROR_ALERT_SOURCES as readonly (string | null)[]).includes(value);
}

export type ErrorAlertStatus =
	| "pending"
	| "sending"
	| "sent"
	| "rate_limited"
	| "failed";

export interface EmailAlertChannelConfig {
	/** Organization members to email; empty means the organization's owners. */
	recipientUserIds: string[];
}

/** The parts of an issue alerts are matched against and describe. */
export interface ErrorAlertIssueFields {
	type: string | null;
	value: string;
	context: string | null;
	path: string | null;
	frames: Pick<StackFrame, "function" | "file" | "line" | "column">[];
}

export function errorAlertMessageText(issue: {
	type: string | null;
	value: string;
	context?: string | null;
}): string {
	const message = issue.type ? `${issue.type}: ${issue.value}` : issue.value;
	return issue.context ? `${issue.context} ${message}` : message;
}

export function errorAlertStackText(
	frames: ErrorAlertIssueFields["frames"],
): string {
	return frames
		.map((frame) => {
			const location = [frame.file, frame.line, frame.column]
				.filter((part) => part !== null)
				.join(":");
			return frame.function
				? `at ${frame.function} (${location})`
				: `at ${location}`;
		})
		.join("\n");
}

/**
 * Whether the glob `pattern` occurs anywhere in `text`, ignoring case. A
 * greedy two-pointer match that only ever backtracks to the last `*`, so it
 * runs in O(text × pattern) at worst and never explodes the way a
 * backtracking regular expression can.
 */
export function globContains(text: string, pattern: string): boolean {
	const subject = text.slice(0, MAX_MATCHED_CHARS).toLowerCase();
	const glob = `*${pattern.toLowerCase()}*`;
	let s = 0;
	let p = 0;
	let star = -1;
	let resume = 0;
	while (s < subject.length) {
		const token = glob[p];
		if (
			token !== undefined &&
			token !== "*" &&
			(token === "?" || token === subject[s])
		) {
			s++;
			p++;
		} else if (token === "*") {
			star = p++;
			resume = s;
		} else if (star !== -1) {
			p = star + 1;
			s = ++resume;
		} else {
			return false;
		}
	}
	while (glob[p] === "*") {
		p++;
	}
	return p === glob.length;
}

/** The first rule that matches the issue, if any. */
export function matchErrorAlertIgnoreRule(
	issue: ErrorAlertIssueFields,
	rules: readonly ErrorAlertIgnoreRule[],
): ErrorAlertIgnoreRule | null {
	const fields: Record<ErrorAlertIgnoreField, () => string> = {
		message: () => errorAlertMessageText(issue),
		stack: () => errorAlertStackText(issue.frames),
		path: () => issue.path ?? "",
	};
	for (const rule of rules.slice(0, MAX_ERROR_ALERT_IGNORE_RULES)) {
		const pattern = rule.pattern.slice(0, MAX_ERROR_ALERT_PATTERN_LENGTH);
		if (pattern.trim() && globContains(fields[rule.field](), pattern)) {
			return rule;
		}
	}
	return null;
}

/** `YYYY-MM-DD` of the UTC day a daily limit is counted in. */
export function errorAlertDay(date: Date): string {
	return date.toISOString().slice(0, 10);
}

/** When the daily limit of `date`'s UTC day resets. */
export function errorAlertDayResetsAt(date: Date): Date {
	const reset = new Date(date);
	reset.setUTCHours(24, 0, 0, 0);
	return reset;
}
