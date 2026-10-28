import { formatUnifiedLogMessage } from "./unified-log.js";

/**
 * Error issues: error-level logs grouped by what went wrong, the way an error
 * tracker groups events. Two errors are the same issue when they have the same
 * type and were thrown from the same place in the app's code; errors without a
 * stack trace fall back to their message with the variable parts (ids,
 * numbers, URLs) masked.
 */

export interface StackFrame {
	function: string | null;
	/** Path of the module, without the deployment's storage prefix. */
	file: string | null;
	line: number | null;
	column: number | null;
	/** Whether the frame is the app's own code, not the runtime's or Ploy's. */
	inApp: boolean;
}

export type ErrorMechanism = "uncaught" | "console";

export interface ParsedError {
	/** `TypeError`, `PaymentDeclinedError`, …; null for a plain log message. */
	type: string | null;
	value: string;
	frames: StackFrame[];
	mechanism: ErrorMechanism;
	/** Text logged before the error, as in `console.error("Checkout failed:", error)`. */
	context: string | null;
	/** A value that is not an Error was thrown (a string, undefined, an object). */
	nonErrorThrown: boolean;
}

export interface ErrorEventInput {
	id: string;
	timestamp: string;
	deploymentId: string;
	requestUrl: string;
	traceId: string | null;
	message: unknown;
	metadata: unknown;
}

export interface ErrorIssueEvent {
	id: string;
	timestamp: string;
	deploymentId: string;
	path: string;
	traceId: string | null;
	value: string;
}

export interface ErrorIssue {
	fingerprint: string;
	type: string | null;
	value: string;
	/** Where the error was thrown: the topmost frame of the app's code. */
	culprit: string | null;
	mechanism: ErrorMechanism;
	context: string | null;
	nonErrorThrown: boolean;
	count: number;
	firstSeen: string;
	lastSeen: string;
	deploymentIds: string[];
	paths: { path: string; count: number }[];
	frames: StackFrame[];
	/** Newest first. */
	events: ErrorIssueEvent[];
	timestamps: string[];
}

const FRAME_PATTERN =
	/\bat (?:async |new )?(?:([^\s()]+(?: \[as [^\]]+\])?) \(([^()]*:\d+:\d+|<anonymous>|native)\)|([^\s()]+:\d+:\d+))/g;
const LOCATION_PATTERN = /^(.*?)(?::(\d+))?(?::(\d+))?$/;
const COLON_TYPE_PATTERN =
	/(?:^|\s)([A-Za-z_$][\w$]*(?:Error|Exception)):\s([\s\S]*)$/;
const SPACE_TYPE_PATTERN = /^([A-Za-z_$][\w$]*(?:Error|Exception))\s([\s\S]*)$/;
const DEPLOYMENT_PREFIX_PATTERN = /^sites\/[^/]+\/[^/]+\//;
const MAX_FINGERPRINT_FRAMES = 5;
const MAX_ISSUE_EVENTS = 10;
const MAX_ISSUE_PATHS = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isAppFile(file: string | null): boolean {
	if (!file) {
		return false;
	}
	return !(
		file === "<anonymous>" ||
		file === "native" ||
		file.startsWith("node:") ||
		file.startsWith("__ploy") ||
		file.includes("/__ploy") ||
		file.includes("node_modules/")
	);
}

function parseFrame(match: RegExpExecArray): StackFrame {
	const [, name, wrappedLocation, bareLocation] = match;
	const location = wrappedLocation ?? bareLocation ?? "";
	const [, rawFile = "", line, column] = LOCATION_PATTERN.exec(location) ?? [];
	const file = rawFile.replace(DEPLOYMENT_PREFIX_PATTERN, "") || null;
	return {
		function: name ?? null,
		file,
		line: line ? Number(line) : null,
		column: column ? Number(column) : null,
		inApp: isAppFile(file),
	};
}

/** The stack frames in a log line, and the text before the first one. */
export function parseStackFrames(text: string): {
	header: string;
	frames: StackFrame[];
} {
	const frames: StackFrame[] = [];
	let headerEnd = text.length;
	for (const match of text.matchAll(FRAME_PATTERN)) {
		if (frames.length === 0) {
			headerEnd = match.index;
		}
		frames.push(parseFrame(match));
	}
	return { header: text.slice(0, headerEnd).trim(), frames };
}

function exceptionMetadata(
	metadata: unknown,
): { name: string; message: string } | null {
	if (!isRecord(metadata) || !isRecord(metadata.exception)) {
		return null;
	}
	const { name, message } = metadata.exception;
	return typeof name === "string" && typeof message === "string"
		? { name, message }
		: null;
}

/**
 * The error an error-level log reports. Uncaught exceptions are logged as
 * `<name> <message> <stack>`, where the stack may or may not repeat the
 * `Name: message` header; console.error calls log their arguments joined by
 * spaces, with an Error argument as its stack.
 */
export function parseErrorLog(
	message: unknown,
	metadata: unknown,
): ParsedError | null {
	const text = formatUnifiedLogMessage(message).trim();
	if (!text) {
		return null;
	}

	const { header, frames } = parseStackFrames(text);
	const exception = exceptionMetadata(metadata);
	const colon = COLON_TYPE_PATTERN.exec(header);
	const space = SPACE_TYPE_PATTERN.exec(header);

	if (exception) {
		// The stack's own header names a subclass whose `name` is set after
		// construction (`class PaymentDeclinedError extends Error`), while the
		// runtime reports the constructor's name.
		const type =
			colon && colon[2]?.trim() === exception.message.trim()
				? (colon[1] ?? exception.name)
				: exception.name;
		return {
			type,
			value: exception.message,
			frames,
			mechanism: "uncaught",
			context: null,
			// An Error always carries a stack; a thrown string, object, or
			// undefined does not.
			nonErrorThrown: frames.length === 0,
		};
	}

	if (colon?.[1]) {
		const context = header.slice(0, colon.index).trim();
		return {
			type: colon[1],
			value: colon[2]?.trim() ?? "",
			frames,
			mechanism: "console",
			context: context || null,
			nonErrorThrown: false,
		};
	}

	// Logs from before uncaught exceptions were marked: `<name> <message>`.
	if (space?.[1]) {
		const value = space[2]?.trim() ?? "";
		return {
			type: space[1],
			value,
			frames,
			mechanism: "uncaught",
			context: null,
			nonErrorThrown: frames.length === 0,
		};
	}

	return {
		type: null,
		value: header || text,
		frames,
		mechanism: "console",
		context: null,
		nonErrorThrown: false,
	};
}

/**
 * Mask the parts of an error message that differ between occurrences of the
 * same error: ids, numbers, hashes, URLs, emails, and timestamps.
 */
export function normalizeErrorMessage(message: string): string {
	return message
		.replace(/\bhttps?:\/\/\S+/g, "<url>")
		.replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, "<email>")
		.replace(
			/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
			"<timestamp>",
		)
		.replace(
			/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
			"<uuid>",
		)
		.replace(/\b(?=[a-z]*\d)[0-9a-f]{8,}\b/gi, "<hex>")
		.replace(/\b[A-Za-z]{1,10}_(?:(?=\w*\d)\w+|[A-Za-z0-9]{10,})\b/g, "<id>")
		.replace(/\b\d+(?:\.\d+)?\b/g, "<n>");
}

function frameLabel(frame: StackFrame): string {
	return `${frame.function ?? "<anonymous>"}@${frame.file ?? "?"}`;
}

/** Two 32-bit FNV-1a hashes with different seeds, as hex. */
function hash(input: string): string {
	let first = 0x811c9dc5;
	let second = 0x01000193 ^ 0x5bd1e995;
	for (let index = 0; index < input.length; index++) {
		const code = input.charCodeAt(index);
		first = Math.imul(first ^ code, 0x01000193);
		second = Math.imul(second ^ code, 0x01000193);
	}
	return [first, second]
		.map((value) => (value >>> 0).toString(16).padStart(8, "0"))
		.join("");
}

/**
 * The key two occurrences of the same error share. Line and column numbers
 * are left out, since they move with every deploy.
 */
export function errorFingerprint(error: ParsedError): string {
	const appFrames = error.frames.filter((frame) => frame.inApp);
	const frames = (appFrames.length > 0 ? appFrames : error.frames).slice(
		0,
		MAX_FINGERPRINT_FRAMES,
	);
	const parts =
		frames.length > 0
			? [error.type ?? "", ...frames.map(frameLabel)]
			: [error.type ?? "", normalizeErrorMessage(error.value)];
	return hash([error.mechanism, ...parts].join("\n"));
}

/** The topmost app frame, as `function (file:line)`. */
export function errorCulprit(frames: StackFrame[]): string | null {
	const frame = frames.find((candidate) => candidate.inApp) ?? frames[0];
	if (!frame) {
		return null;
	}
	const location = frame.file
		? `${frame.file}${frame.line !== null ? `:${String(frame.line)}` : ""}`
		: null;
	if (frame.function && location) {
		return `${frame.function} (${location})`;
	}
	return frame.function ?? location;
}

function requestPath(requestUrl: string): string {
	try {
		return new URL(requestUrl).pathname;
	} catch {
		return requestUrl;
	}
}

/**
 * Whether a log is the user's worker reporting an error. The dispatcher logs
 * its own copy of every uncaught exception it rethrows, with Ploy's frames
 * instead of the app's, and a summary of the failed request; both would count
 * each error twice.
 */
function isWorkerLog(metadata: unknown): boolean {
	return !isRecord(metadata) || metadata.source !== "dispatcher";
}

/** Group error-level logs into issues, most recently seen first. */
export function groupErrorEvents(events: ErrorEventInput[]): ErrorIssue[] {
	const issues = new Map<string, ErrorIssue>();
	const pathCounts = new Map<string, Map<string, number>>();
	const deployments = new Map<string, Set<string>>();

	const newestFirst = [...events].sort((a, b) =>
		b.timestamp.localeCompare(a.timestamp),
	);
	for (const event of newestFirst) {
		if (!isWorkerLog(event.metadata)) {
			continue;
		}
		const parsed = parseErrorLog(event.message, event.metadata);
		if (!parsed) {
			continue;
		}
		const fingerprint = errorFingerprint(parsed);
		const path = requestPath(event.requestUrl);

		let issue = issues.get(fingerprint);
		if (!issue) {
			issue = {
				fingerprint,
				type: parsed.type,
				value: parsed.value,
				culprit: errorCulprit(parsed.frames),
				mechanism: parsed.mechanism,
				context: parsed.context,
				nonErrorThrown: parsed.nonErrorThrown,
				count: 0,
				firstSeen: event.timestamp,
				lastSeen: event.timestamp,
				deploymentIds: [],
				paths: [],
				frames: parsed.frames,
				events: [],
				timestamps: [],
			};
			issues.set(fingerprint, issue);
			pathCounts.set(fingerprint, new Map());
			deployments.set(fingerprint, new Set());
		}

		issue.count += 1;
		issue.firstSeen = event.timestamp;
		issue.timestamps.push(event.timestamp);
		deployments.get(fingerprint)?.add(event.deploymentId);
		const counts = pathCounts.get(fingerprint);
		counts?.set(path, (counts.get(path) ?? 0) + 1);
		if (issue.events.length < MAX_ISSUE_EVENTS) {
			issue.events.push({
				id: event.id,
				timestamp: event.timestamp,
				deploymentId: event.deploymentId,
				path,
				traceId: event.traceId,
				value: parsed.value,
			});
		}
	}

	return [...issues.values()].map((issue) => ({
		...issue,
		deploymentIds: [...(deployments.get(issue.fingerprint) ?? [])],
		paths: [...(pathCounts.get(issue.fingerprint) ?? new Map<string, number>())]
			.map(([path, count]) => ({ path, count }))
			.sort((a, b) => b.count - a.count)
			.slice(0, MAX_ISSUE_PATHS),
	}));
}
