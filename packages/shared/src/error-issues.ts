import { formatUnifiedLogMessage, MAX_LOG_FIELD_CHARS } from "./unified-log.js";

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
	/** Distinct request paths; `paths` lists only the most frequent. */
	pathCount: number;
	/** `metadata.source` of the logs: `worker`, `email`, `cron`, …; null when unset. */
	source: string | null;
}

export interface ErrorIssueGroups {
	/** Most recently seen first. */
	issues: ErrorIssue[];
	/** Distinct request paths across all issues. */
	pathCount: number;
}

// A V8 frame starts a line or follows the run of spaces that separates an
// uncaught exception's message from its stack, so "failed at 10:30:15" in
// prose is not read as one. A location names a file: it has a letter, a dot,
// or a slash before its line and column.
const FRAME_PATTERN =
	/(?<=^|\s\s)at (?:async |new )?(?:([^\s()]+(?: \[as [^\]]+\])?) \(((?=[^()]*[A-Za-z_./])[^()]*:\d+:\d+|<anonymous>|native)\)|((?=[^\s()]*[A-Za-z_./])[^\s()]+:\d+:\d+))/g;
const LOCATION_PATTERN = /^(.*?)(?::(\d+))?(?::(\d+))?$/;
// `Error`, `TypeError`, `PaymentDeclinedError`, `DOMException`, …
const ERROR_NAME = String.raw`((?:[A-Za-z_$][\w$]*)?(?:Error|Exception))`;
const COLON_TYPE_PATTERN = new RegExp(
	String.raw`(?:^|\s)${ERROR_NAME}:\s([\s\S]*)$`,
);
const SPACE_TYPE_PATTERN = new RegExp(String.raw`^${ERROR_NAME}\s([\s\S]*)$`);
const NAMED_MESSAGE_PATTERN = new RegExp(
	String.raw`^${ERROR_NAME}:\s([\s\S]*)$`,
);
const DEPLOYMENT_PREFIX_PATTERN = /^sites\/[^/]+\/[^/]+\//;
const MAX_FINGERPRINT_FRAMES = 5;
const MAX_ISSUE_EVENTS = 10;
const MAX_ISSUE_PATHS = 5;
/** An exception log holds a message and a stack, each capped at the log limit. */
const MAX_PARSED_CHARS = 2 * MAX_LOG_FIELD_CHARS;
/** How far apart the dispatcher's copy of an exception and the worker's may be. */
const DUPLICATE_WINDOW_MS = 10_000;
/** What a thrown non-Error is reported as when the legacy log can't say. */
const NON_ERROR_VALUES = new Set(["undefined", "null", "#<Object>"]);
const PLATFORM_LOG_PREFIXES = [
	"[handler] ",
	"Worker exceeded its CPU time limit",
];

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
): { name: string; message: string; hasStack: boolean | null } | null {
	if (!isRecord(metadata) || !isRecord(metadata.exception)) {
		return null;
	}
	const { name, message, hasStack } = metadata.exception;
	return typeof name === "string" && typeof message === "string"
		? {
				name,
				message,
				hasStack: typeof hasStack === "boolean" ? hasStack : null,
			}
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
	const text = formatUnifiedLogMessage(message)
		.slice(0, MAX_PARSED_CHARS)
		.trim();
	if (!text) {
		return null;
	}

	const { header, frames } = parseStackFrames(text);
	const exception = exceptionMetadata(metadata);
	const colon = COLON_TYPE_PATTERN.exec(header);
	const space = SPACE_TYPE_PATTERN.exec(header);

	if (exception) {
		// A rethrown error's message can carry its own `Name: ` prefix.
		const named = NAMED_MESSAGE_PATTERN.exec(exception.message);
		const value = named?.[2]?.trim() ?? exception.message.trim();
		// The stack's own header names a subclass whose `name` is set after
		// construction (`class PaymentDeclinedError extends Error`), while the
		// runtime reports the constructor's name.
		const type =
			named?.[1] ??
			(colon?.[1] && colon[2]?.trim() === value ? colon[1] : exception.name);
		return {
			type,
			value,
			frames,
			mechanism: "uncaught",
			context: null,
			// An Error always carries a stack, even one without frames; a
			// thrown string, object, or undefined does not.
			nonErrorThrown:
				exception.hasStack === null
					? frames.length === 0 && NON_ERROR_VALUES.has(value)
					: !exception.hasStack,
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
			nonErrorThrown: frames.length === 0 && NON_ERROR_VALUES.has(value),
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
 * are left out, since they move with every deploy. Logs Ploy writes for a
 * failure outside a request (a cron run, a dead-lettered queue message, …)
 * name what failed in `metadata.issueKey`, so the same error in two cron
 * jobs is two issues.
 */
export function errorFingerprint(
	error: ParsedError,
	issueKey: string | null = null,
): string {
	const appFrames = error.frames.filter((frame) => frame.inApp);
	const frames = (appFrames.length > 0 ? appFrames : error.frames).slice(
		0,
		MAX_FINGERPRINT_FRAMES,
	);
	// Frames without a function name all read `<anonymous>@index.js` in a
	// bundled deployment, so they alone can't tell two bugs apart.
	const named = frames.some((frame) => frame.function !== null);
	const parts = [
		...(issueKey ? [issueKey] : []),
		error.type ?? "",
		...frames.map(frameLabel),
		...(named ? [] : [normalizeErrorMessage(error.value)]),
	];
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

function metadataString(metadata: unknown, key: string): string | null {
	if (!isRecord(metadata)) {
		return null;
	}
	const value = metadata[key];
	return typeof value === "string" && value ? value : null;
}

function isDispatcherLog(metadata: unknown): boolean {
	return isRecord(metadata) && metadata.source === "dispatcher";
}

/**
 * Logs Ploy writes about a request rather than errors the app raised: the
 * dispatcher's summary of a failed request and the CPU limit notice. Failed
 * requests already counts both.
 */
function isPlatformLog(metadata: unknown, text: string): boolean {
	return (
		(isRecord(metadata) && metadata.platform !== undefined) ||
		PLATFORM_LOG_PREFIXES.some((prefix) => text.startsWith(prefix))
	);
}

interface ParsedEvent {
	event: ErrorEventInput;
	parsed: ParsedError;
	path: string;
	time: number;
}

function duplicateKey(entry: ParsedEvent): string {
	return [entry.path, entry.parsed.type ?? "", entry.parsed.value].join("\n");
}

/**
 * Group error-level logs into issues. The dispatcher logs its own copy of each
 * uncaught exception a user worker throws, with Ploy's frames instead of the
 * app's; a copy is dropped when the worker's log of the same error on the same
 * path is close by, so each error counts once while errors only the dispatcher
 * saw (a worker that fails to load) still show.
 */
export function groupErrorEvents(events: ErrorEventInput[]): ErrorIssueGroups {
	const parsedEvents = events.flatMap((event): ParsedEvent[] => {
		const parsed = parseErrorLog(event.message, event.metadata);
		if (
			!parsed ||
			isPlatformLog(event.metadata, parsed.context ?? parsed.value)
		) {
			return [];
		}
		return [
			{
				event,
				parsed,
				path: requestPath(event.requestUrl),
				time: new Date(event.timestamp).getTime(),
			},
		];
	});

	const workerTimes = new Map<string, number[]>();
	for (const entry of parsedEvents) {
		if (!isDispatcherLog(entry.event.metadata)) {
			const key = duplicateKey(entry);
			const times = workerTimes.get(key);
			if (times) {
				times.push(entry.time);
			} else {
				workerTimes.set(key, [entry.time]);
			}
		}
	}
	const counted = parsedEvents.filter(
		(entry) =>
			!isDispatcherLog(entry.event.metadata) ||
			!(workerTimes.get(duplicateKey(entry)) ?? []).some(
				(time) => Math.abs(time - entry.time) <= DUPLICATE_WINDOW_MS,
			),
	);

	const issues = new Map<string, ErrorIssue>();
	const pathCounts = new Map<string, Map<string, number>>();
	const deployments = new Map<string, Set<string>>();
	const allPaths = new Set<string>();

	counted.sort((a, b) => b.event.timestamp.localeCompare(a.event.timestamp));
	for (const { event, parsed, path } of counted) {
		const fingerprint = errorFingerprint(
			parsed,
			metadataString(event.metadata, "issueKey"),
		);
		// Empty for a log stored while request logs of the project were off.
		if (path) {
			allPaths.add(path);
		}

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
				pathCount: 0,
				source: metadataString(event.metadata, "source"),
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
		if (path) {
			counts?.set(path, (counts.get(path) ?? 0) + 1);
		}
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

	return {
		issues: [...issues.values()].map((issue) => {
			const counts =
				pathCounts.get(issue.fingerprint) ?? new Map<string, number>();
			return {
				...issue,
				deploymentIds: [...(deployments.get(issue.fingerprint) ?? [])],
				paths: [...counts]
					.map(([path, count]) => ({ path, count }))
					.sort((a, b) => b.count - a.count)
					.slice(0, MAX_ISSUE_PATHS),
				pathCount: counts.size,
			};
		}),
		pathCount: allPaths.size,
	};
}
