"use client";

import {
	AlertCircle,
	AlertTriangle,
	Bug,
	Check,
	Copy,
	Info,
	ListTree,
} from "lucide-react";
import {
	useMemo,
	useEffect,
	useRef,
	useCallback,
	useState,
	type MouseEvent,
	type ReactNode,
} from "react";

import { prettyPrintEmbeddedJson } from "@/components/json-aware-text";
import { cn, formatBytes, formatDuration, formatLogTime } from "@/lib/utils";

import { attributionLabel } from "@meetploy/shared";

import type {
	HttpLogData,
	UnifiedLogMessage,
	WorkerJobKind,
} from "@meetploy/shared";

export type { HttpLogData, UnifiedLogMessage } from "@meetploy/shared";

// ============================================================================
// Types
// ============================================================================

export type LogLevel =
	| "info"
	| "error"
	| "warning"
	| "log"
	| "warn"
	| "debug"
	| "trace";

export interface LogEntry {
	id: string;
	createdAt?: string;
	timestamp?: string;
	level: LogLevel;
	/** Message can be a pre-formatted string (from API) or a UnifiedLogMessage object */
	message?: UnifiedLogMessage | string;
	/** Build command (for build logs) */
	command?: string | null;
	/** Request URL (for live logs) */
	requestUrl?: string;
	/** Trace ID for correlating live logs with request logs */
	traceId?: string | null;
}

/**
 * Summary field configuration for rendering fields before the message.
 * Each field extracts a value from the log entry and renders it with styling.
 */
export interface SummaryField {
	/** Unique key for React rendering */
	key: string;
	/** Width class (e.g., "w-16", "w-40") */
	width: string;
	/** Color class (e.g., "text-blue-400") */
	color?: string;
	/** Extract the value to display from the log entry */
	getValue: (log: LogEntry) => string | number | null | undefined;
	/** Optional color function based on the value */
	getColor?: (value: string | number | null | undefined) => string;
	/** Optional format function */
	format?: (value: string | number | null | undefined) => string;
	/** Optional click handler - receives the full log entry */
	onClick?: (log: LogEntry) => void;
	/** If set, renders a copy icon next to the value that copies the returned string */
	copyValue?: (log: LogEntry) => string | null | undefined;
}

export interface LogsViewerProps {
	logs: LogEntry[];
	isLoading?: boolean;
	autoScroll?: boolean;
	emptyMessage?: string;
	className?: string;
	/** Whether to parse ANSI escape codes in messages (for build logs) */
	parseAnsi?: boolean;
	/** Summary fields to display before the message */
	summaryFields?: SummaryField[];
	/** Whether to show wall time, CPU time and bandwidth after the message (for HTTP logs) */
	showTimings?: boolean;
	/** Optional title for the header */
	title?: string;
	/** Whether to show the header */
	showHeader?: boolean;
	/** Controlled request cause filter; "all" shows every request */
	attributionFilter?: string;
	onAttributionFilterChange?: (value: string) => void;
}

// ============================================================================
// ANSI Text Parser
// ============================================================================

const ANSI_COLORS: Record<string, string> = {
	// Foreground colors
	"30": "text-gray-900 dark:text-gray-900",
	"31": "text-red-600 dark:text-red-500",
	"32": "text-green-600 dark:text-green-500",
	"33": "text-yellow-600 dark:text-yellow-500",
	"34": "text-blue-600 dark:text-blue-500",
	"35": "text-purple-600 dark:text-purple-500",
	"36": "text-cyan-600 dark:text-cyan-500",
	"37": "text-gray-700 dark:text-gray-300",
	"90": "text-gray-500 dark:text-gray-500",
	"91": "text-red-500 dark:text-red-400",
	"92": "text-green-500 dark:text-green-400",
	"93": "text-yellow-500 dark:text-yellow-400",
	"94": "text-blue-500 dark:text-blue-400",
	"95": "text-purple-500 dark:text-purple-400",
	"96": "text-cyan-500 dark:text-cyan-400",
	"97": "text-gray-900 dark:text-white",
	// Background colors
	"40": "bg-gray-900",
	"41": "bg-red-500",
	"42": "bg-green-500",
	"43": "bg-yellow-500",
	"44": "bg-blue-500",
	"45": "bg-purple-500",
	"46": "bg-cyan-500",
	"47": "bg-gray-300",
	"100": "bg-gray-500",
	"101": "bg-red-400",
	"102": "bg-green-400",
	"103": "bg-yellow-400",
	"104": "bg-blue-400",
	"105": "bg-purple-400",
	"106": "bg-cyan-400",
	"107": "bg-white",
};

const ANSI_STYLES: Record<string, string> = {
	"1": "font-bold",
	"2": "opacity-50",
	"3": "italic",
	"4": "underline",
};

interface AnsiSegment {
	text: string;
	classes: string[];
}

function parseAnsiText(text: string): AnsiSegment[] {
	const segments: AnsiSegment[] = [];
	// eslint-disable-next-line no-control-regex
	const regex = /\x1b\[([0-9;]+)m/g;
	let lastIndex = 0;
	let currentClasses: string[] = [];

	let match;

	while ((match = regex.exec(text)) !== null) {
		if (match.index > lastIndex) {
			const textSegment = text.substring(lastIndex, match.index);
			if (textSegment) {
				segments.push({
					text: textSegment,
					classes: [...currentClasses],
				});
			}
		}

		const codes = match[1].split(";");
		for (const code of codes) {
			if (code === "0" || code === "") {
				currentClasses = [];
			} else if (ANSI_COLORS[code]) {
				currentClasses.push(ANSI_COLORS[code]);
			} else if (ANSI_STYLES[code]) {
				currentClasses.push(ANSI_STYLES[code]);
			}
		}

		lastIndex = regex.lastIndex;
	}

	if (lastIndex < text.length) {
		segments.push({
			text: text.substring(lastIndex),
			classes: [...currentClasses],
		});
	}

	return segments;
}

function AnsiText({ children }: { children: string }) {
	const segments = useMemo(() => parseAnsiText(children), [children]);

	if (segments.length === 0) {
		return children;
	}

	return (
		<>
			{segments.map((segment, i) => {
				if (segment.classes.length === 0) {
					return <span key={i}>{segment.text}</span>;
				}
				return (
					<span key={i} className={segment.classes.join(" ")}>
						{segment.text}
					</span>
				);
			})}
		</>
	);
}

// ============================================================================
// Message Formatting
// ============================================================================

/**
 * Formats a unified log message for display.
 * Shows both message and payload when both are present so all console.log
 * arguments are visible. Handles HTTP logs, pre-formatted strings, and
 * legacy data shapes.
 */
function formatMessage(logMessage?: UnifiedLogMessage | string): string {
	if (!logMessage) {
		return "";
	}

	// Handle pre-formatted string messages from the API
	if (typeof logMessage === "string") {
		return logMessage;
	}

	// For HTTP request logs, generate message from HTTP data
	if (logMessage.http) {
		const { method, statusCode, path } = logMessage.http;
		const status = statusCode ?? "---";
		return `${method ?? "Unavailable"} ${String(status)} ${path ?? "Path unavailable"}`;
	}

	const parts: string[] = [];

	if (logMessage.message !== undefined) {
		parts.push(logMessage.message);
	}

	if (logMessage.payload !== undefined && logMessage.payload !== null) {
		const payloadStr =
			typeof logMessage.payload === "string"
				? logMessage.payload
				: JSON.stringify(logMessage.payload);
		parts.push(payloadStr);
	}

	if (parts.length > 0) {
		return parts.join(" ");
	}

	return "";
}

// ============================================================================
// Component
// ============================================================================

function getLevelColor(level: LogLevel): string {
	switch (level) {
		case "error":
			return "text-red-500 dark:text-red-400";
		case "warning":
		case "warn":
			return "text-yellow-600 dark:text-yellow-400";
		case "debug":
			return "text-cyan-600 dark:text-cyan-400";
		case "trace":
			return "text-purple-500 dark:text-purple-400";
		case "info":
		case "log":
		default:
			return "text-gray-600 dark:text-gray-300";
	}
}

function getLevelIcon(level: LogLevel) {
	switch (level) {
		case "error":
			return (
				<AlertCircle className="size-3.5 text-red-500 dark:text-red-400" />
			);
		case "warning":
		case "warn":
			return (
				<AlertTriangle className="size-3.5 text-orange-500 dark:text-orange-400" />
			);
		case "debug":
			return <Bug className="size-3.5 text-cyan-600 dark:text-cyan-400" />;
		case "trace":
			return (
				<ListTree className="size-3.5 text-purple-500 dark:text-purple-400" />
			);
		case "info":
		case "log":
		default:
			return <Info className="size-3.5 text-gray-400 dark:text-gray-500" />;
	}
}

// ============================================================================
// Pre-built Summary Field Helpers
// ============================================================================

function getHttpStatusColor(statusCode: number | null | undefined): string {
	if (!statusCode) {
		return "text-gray-400";
	}
	if (statusCode >= 500) {
		return "text-red-500 dark:text-red-400";
	}
	if (statusCode >= 400) {
		return "text-red-500 dark:text-red-400";
	}
	if (statusCode >= 300) {
		return "text-yellow-600 dark:text-yellow-400";
	}
	return "text-green-600 dark:text-green-400";
}

/**
 * Safely extracts the http data from a log message.
 * Returns undefined if the message is a string or doesn't have http data.
 */
function getHttpData(
	message?: UnifiedLogMessage | string,
): HttpLogData | undefined {
	if (!message || typeof message === "string") {
		return undefined;
	}
	return message.http;
}

/** Formats a request timing in milliseconds, e.g. "<1ms", "42ms", "1.3s". */
function formatTiming(ms: number): string {
	if (ms > 0 && ms < 1) {
		return "<1ms";
	}
	return formatDuration(Math.round(ms));
}

/** Summary field for HTTP status code */
export const httpStatusField: SummaryField = {
	key: "http-status",
	width: "w-10",
	getValue: (log) => getHttpData(log.message)?.statusCode,
	getColor: (value) => getHttpStatusColor(value as number | null | undefined),
	format: (value) =>
		value !== null && value !== undefined ? String(value) : "---",
};

/** Summary field for HTTP method */
export const httpMethodField: SummaryField = {
	key: "http-method",
	width: "w-12",
	color: "text-blue-600 dark:text-blue-400",
	getValue: (log) => getHttpData(log.message)?.method,
};

/** Summary field for build command */
export const buildCommandField: SummaryField = {
	key: "build-command",
	width: "w-40",
	color: "text-blue-600 dark:text-blue-400",
	getValue: (log) => log.command,
	format: (value) => (value ? `[${String(value)}]` : ""),
};

/**
 * Strips the protocol and host from a request URL so only the path (and query)
 * is shown. Keeps the value identical across entries from the same host, which
 * makes the fixed-width column align and shows the part that actually varies.
 */
function formatRequestUrl(value: string | number | null | undefined): string {
	if (value === null || value === undefined) {
		return "";
	}
	const str = String(value);
	try {
		const url = new URL(str);
		return `${url.pathname}${url.search}` || str;
	} catch {
		return str;
	}
}

/** Summary field for request URL (live logs) */
export const requestUrlField: SummaryField = {
	key: "request-url",
	width: "w-64",
	color: "text-blue-600 dark:text-blue-400",
	getValue: (log) => log.requestUrl,
	format: formatRequestUrl,
};

/**
 * Creates a summary field for trace ID that shows a truncated version
 * and fires an onClick callback when clicked.
 */
export function makeTraceIdField(
	onTraceIdClick: (traceId: string) => void,
): SummaryField {
	return {
		key: "trace-id",
		width: "w-20",
		color: "text-purple-600 dark:text-purple-400",
		getValue: (log) => (log.traceId ? log.traceId.substring(0, 8) : undefined),
		onClick: (log) => {
			if (log.traceId) {
				onTraceIdClick(log.traceId);
			}
		},
		copyValue: (log) => log.traceId,
	};
}

const TRIGGERS: Record<WorkerJobKind, { label: string; description: string }> =
	{
		cron: {
			label: "cron trigger",
			description: "Invoked by a scheduled cron trigger",
		},
		queue: {
			label: "queue message",
			description: "Invoked to deliver a queue message",
		},
		timer: {
			label: "timer",
			description: "Invoked by a timer firing",
		},
		workflow: {
			label: "workflow",
			description: "Invoked to run a workflow step",
		},
		email: {
			label: "email",
			description: "Invoked to deliver a received email",
		},
	};

function InternalBadge({
	title,
	children,
}: {
	title: string;
	children: ReactNode;
}) {
	return (
		<span
			title={title}
			className="mt-1 inline-flex items-center rounded px-1.5 py-0.5 font-sans text-xs bg-indigo-50 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300"
		>
			{children}
		</span>
	);
}

function CopyButton({ value }: { value: string }) {
	const [copied, setCopied] = useState(false);
	const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (timeoutRef.current) {
				clearTimeout(timeoutRef.current);
			}
		};
	}, []);

	const handleCopy = useCallback(
		async (e: MouseEvent) => {
			e.stopPropagation();
			try {
				await navigator.clipboard.writeText(value);
				setCopied(true);
				if (timeoutRef.current) {
					clearTimeout(timeoutRef.current);
				}
				timeoutRef.current = setTimeout(() => {
					setCopied(false);
				}, 1500);
			} catch {
				// noop — clipboard write can fail in non-secure contexts
			}
		},
		[value],
	);

	return (
		<button
			type="button"
			onClick={handleCopy}
			aria-label={copied ? "Copied" : "Copy"}
			title={copied ? "Copied" : "Copy"}
			className={cn(
				"shrink-0 p-0.5 rounded text-gray-400 dark:text-gray-500",
				"hover:text-gray-700 dark:hover:text-gray-200",
				"hover:bg-gray-100 dark:hover:bg-white/[0.08]",
				"transition-colors cursor-pointer",
			)}
		>
			{copied ? (
				<Check className="size-3 text-green-600 dark:text-green-400" />
			) : (
				<Copy className="size-3" />
			)}
		</button>
	);
}

// ============================================================================
// Glass Container Styles
// ============================================================================

const glassContainerStyles = cn(
	"relative overflow-hidden",
	"dark:bg-[#1a1a1a] bg-white",
	"border dark:border-white/[0.08] border-gray-200",
	"backdrop-blur-xl",
	"rounded-2xl",
	"dark:shadow-[0_8px_32px_rgba(0,0,0,0.4)] shadow-[0_2px_8px_rgba(0,0,0,0.04)]",
);

export function LogsViewer({
	logs,
	isLoading = false,
	autoScroll = true,
	emptyMessage = "No logs available",
	className = "h-[400px]",
	parseAnsi = false,
	summaryFields = [],
	showTimings = false,
	title,
	showHeader = true,
	attributionFilter: controlledAttributionFilter,
	onAttributionFilterChange,
}: LogsViewerProps) {
	const containerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (autoScroll && containerRef.current && logs.length > 0) {
			containerRef.current.scrollTop = containerRef.current.scrollHeight;
		}
	}, [logs, autoScroll]);

	const formatTimestamp = useCallback((log: LogEntry): string => {
		const timestamp = log.timestamp ?? log.createdAt;
		return formatLogTime(timestamp);
	}, []);

	const renderSummaryField = useCallback(
		(log: LogEntry, field: SummaryField) => {
			const value = field.getValue(log);
			if (value === null || value === undefined) {
				return null;
			}

			const displayValue = field.format ? field.format(value) : String(value);
			if (!displayValue) {
				return null;
			}

			const colorClass = field.getColor
				? field.getColor(value)
				: (field.color ?? "text-gray-600 dark:text-gray-300");

			const copyText = field.copyValue?.(log);

			const valueElement = field.onClick ? (
				<button
					type="button"
					title={displayValue}
					className={cn(
						"shrink-0 truncate text-left",
						field.width,
						colorClass,
						"hover:underline cursor-pointer",
					)}
					onClick={() => {
						field.onClick!(log);
					}}
				>
					{displayValue}
				</button>
			) : (
				<span
					title={displayValue}
					className={cn("shrink-0 truncate", field.width, colorClass)}
				>
					{displayValue}
				</span>
			);

			if (copyText) {
				return (
					<span
						key={field.key}
						className="flex items-center gap-1 shrink-0 min-w-0"
					>
						{valueElement}
						<CopyButton value={copyText} />
					</span>
				);
			}

			// The value element must be a direct flex item for its width/truncate
			// to apply, so wrap it in a flex container rather than a plain span.
			return (
				<span key={field.key} className="flex shrink-0 min-w-0">
					{valueElement}
				</span>
			);
		},
		[],
	);

	const renderLogEntry = useCallback(
		(log: LogEntry) => {
			const messageText = prettyPrintEmbeddedJson(formatMessage(log.message));
			const httpData = getHttpData(log.message);
			const isHttpLog = !!httpData;
			const wallTime = httpData?.wallTime ?? null;
			const cpuTime = httpData?.cpuTime ?? null;
			// Rows logged before the runtime reported timings carry 0 for both.
			const hasTimings = (wallTime ?? 0) > 0 || (cpuTime ?? 0) > 0;
			// Rows logged before the runtime reported body sizes have neither.
			const requestSize = httpData?.requestSize ?? null;
			const responseSize = httpData?.responseSize ?? null;
			const hasBandwidth = requestSize !== null || responseSize !== null;
			const bandwidth = (requestSize ?? 0) + (responseSize ?? 0);

			return (
				<div
					key={log.id}
					className={cn(
						"flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-4",
						"py-1.5 px-3 rounded-lg",
						"font-mono text-xs sm:text-sm leading-relaxed",
						"transition-colors duration-150",
						"hover:bg-gray-50 dark:hover:bg-white/[0.04]",
						"border-b border-transparent hover:border-gray-100 dark:hover:border-white/[0.04]",
					)}
				>
					{/* Timestamp */}
					<span className="text-gray-500 dark:text-gray-500 shrink-0 w-24 select-none">
						{formatTimestamp(log)}
					</span>

					{/* Severity Icon */}
					<span className="shrink-0 flex items-center justify-center w-4">
						{getLevelIcon(log.level)}
					</span>

					{/* Summary Fields */}
					{summaryFields.map((field) => renderSummaryField(log, field))}

					<div className="min-w-0 flex-1">
						{/* Message */}
						<span
							className={cn(
								"block break-all whitespace-pre-wrap",
								isHttpLog
									? "text-gray-700 dark:text-gray-300"
									: getLevelColor(log.level),
							)}
						>
							{parseAnsi ? <AnsiText>{messageText}</AnsiText> : messageText}
						</span>

						{httpData?.caller ? (
							<InternalBadge
								title={`Invoked through a service binding by deployment ${httpData.caller.deploymentId}, without leaving the platform network`}
							>
								Internal · from{" "}
								{httpData.caller.projectName ?? httpData.caller.deploymentId}
							</InternalBadge>
						) : (
							httpData?.trigger && (
								<InternalBadge title={TRIGGERS[httpData.trigger].description}>
									Internal · {TRIGGERS[httpData.trigger].label}
								</InternalBadge>
							)
						)}

						{httpData?.attribution && (
							<details className="mt-1 min-w-0 text-gray-700 dark:text-gray-300">
								<summary className="cursor-pointer">
									{attributionLabel(httpData.attribution)}
									{httpData.attribution.confidence === "suspected"
										? " · suspected"
										: ""}
								</summary>
								<div className="mt-2 border-l border-gray-200 pl-3 space-y-1 text-xs break-words dark:border-gray-700">
									<p>
										Response: {httpData.attribution.responseSource}. Confidence:{" "}
										{httpData.attribution.confidence}.
									</p>
									<p>
										{httpData.attribution.service
											? `${httpData.attribution.service}: `
											: ""}
										{httpData.attribution.code.replaceAll("_", " ")}
									</p>
									{httpData.attribution.confidence !== "confirmed" && (
										<p>
											The response source does not establish the underlying
											cause.
										</p>
									)}
									{httpData.attribution.missingEvidence && (
										<p>
											Unavailable evidence:{" "}
											{httpData.attribution.missingEvidenceReasons
												?.map((reason) => reason.replaceAll("_", " "))
												.join(", ") || "request details"}
											.
										</p>
									)}
									{httpData.requestId && (
										<div className="flex gap-2 items-center">
											<span className="min-w-0 break-all">
												{httpData.requestId}
											</span>
											<CopyButton value={httpData.requestId} />
										</div>
									)}
									{httpData.diagnosticTimeline?.map((event) => (
										<p key={event.eventId}>
											{formatLogTime(event.timestamp)} · {event.service} ·{" "}
											{event.code.replaceAll("_", " ")}
										</p>
									))}
								</div>
							</details>
						)}
					</div>
					{/* Wall time, CPU time and bandwidth (optional, typically for HTTP logs).
					    Every column renders, empty if unknown, so the columns line up. */}
					{showTimings && (hasTimings || hasBandwidth) && (
						<span className="flex shrink-0 gap-3 ml-auto tabular-nums">
							<span
								title="Wall time: how long the request took, including waiting on I/O"
								className="w-16 text-right text-purple-600 dark:text-purple-400"
							>
								{hasTimings && wallTime !== null && formatTiming(wallTime)}
							</span>
							<span
								title="CPU time: time spent running your code"
								className="w-20 text-right text-gray-500 dark:text-gray-400"
							>
								{hasTimings &&
									cpuTime !== null &&
									`CPU ${formatTiming(cpuTime)}`}
							</span>
							<span
								title={
									hasBandwidth
										? `Bandwidth: ${formatBytes(requestSize ?? 0)} received in the request body, ${formatBytes(responseSize ?? 0)} sent in the response body`
										: undefined
								}
								className="w-20 text-right text-sky-600 dark:text-sky-400"
							>
								{hasBandwidth && formatBytes(bandwidth)}
							</span>
						</span>
					)}
				</div>
			);
		},
		[
			formatTimestamp,
			summaryFields,
			renderSummaryField,
			parseAnsi,
			showTimings,
		],
	);

	const [localAttributionFilter, setLocalAttributionFilter] = useState("all");
	const attributionFilter =
		controlledAttributionFilter ?? localAttributionFilter;
	const setAttributionFilter =
		onAttributionFilterChange ?? setLocalAttributionFilter;
	const filteredLogs = useMemo(
		() =>
			attributionFilter === "all"
				? logs
				: logs.filter((log) => {
						const data = getHttpData(log.message);
						if (!data) {
							return false;
						}
						return data.attribution
							? attributionLabel(data.attribution) === attributionFilter
							: attributionFilter === "Cause unknown";
					}),
		[logs, attributionFilter],
	);
	const content = useMemo(() => {
		if (isLoading && logs.length === 0) {
			return (
				<div className="flex items-center justify-center h-full p-6">
					<div className="text-sm text-gray-500 dark:text-gray-400">
						Loading logs...
					</div>
				</div>
			);
		}

		if (logs.length === 0) {
			return (
				<div className="flex items-center justify-center h-full p-6">
					<div className="text-sm text-gray-500 dark:text-gray-400">
						{emptyMessage}
					</div>
				</div>
			);
		}

		return (
			<div className="space-y-0.5 p-3">{filteredLogs.map(renderLogEntry)}</div>
		);
	}, [isLoading, logs, filteredLogs, emptyMessage, renderLogEntry]);

	return (
		<div className={cn(glassContainerStyles, "flex flex-col", className)}>
			{/* Gradient overlay - dark mode */}
			<div
				className="absolute inset-0 pointer-events-none dark:block hidden"
				style={{
					background:
						"radial-gradient(circle at top left, rgba(255, 255, 255, 0.08) 0%, transparent 50%)",
				}}
			/>
			{/* Gradient overlay - light mode */}
			<div
				className="absolute inset-0 pointer-events-none block dark:hidden"
				style={{
					background:
						"radial-gradient(circle at top left, rgba(0, 0, 0, 0.06) 0%, transparent 50%)",
				}}
			/>

			{(attributionFilter !== "all" ||
				logs.some((log) => getHttpData(log.message)?.attribution)) && (
				<label className="relative z-10 px-3 pt-2 text-sm">
					Filter loaded requests:{" "}
					<select
						aria-label="Request attribution"
						value={attributionFilter}
						onChange={(event) => setAttributionFilter(event.target.value)}
						className="bg-transparent border rounded px-2 py-1"
					>
						{[
							"all",
							"Ploy issue",
							"Application response",
							"Application exception",
							"Application input / limit",
							"Cause unknown",
							"Client connection closed",
						].map((value) => (
							<option key={value} value={value}>
								{value === "all" ? "All causes" : value}
							</option>
						))}
					</select>
				</label>
			)}
			{/* Header */}
			{showHeader && (
				<div className="relative z-10 px-6 py-4 border-b dark:border-white/[0.08] border-gray-200 dark:bg-white/[0.02] bg-gray-50/50">
					<h2 className="font-semibold text-sm tracking-wide text-gray-900 dark:text-white">
						{title ?? "Logs"}
						<span className="text-gray-500 dark:text-gray-500 ml-2 font-normal">
							({filteredLogs.length}
							{filteredLogs.length !== logs.length ? ` of ${logs.length}` : ""})
						</span>
					</h2>
				</div>
			)}

			{/* Content */}
			<div
				ref={containerRef}
				className={cn(
					"relative z-10 flex-1 overflow-y-auto overflow-x-auto",
					"scrollbar-thin scrollbar-thumb-gray-300 dark:scrollbar-thumb-white/10 scrollbar-track-transparent",
				)}
			>
				{content}
			</div>
		</div>
	);
}
