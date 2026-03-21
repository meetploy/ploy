"use client";

import { AlertCircle, AlertTriangle, Bug, Info, ListTree } from "lucide-react";
import { useMemo, useEffect, useRef, useCallback, useState } from "react";

import { cn, formatLogTime } from "@/lib/utils";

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

export interface HttpLogData {
	method: string;
	path: string;
	statusCode: number | null;
	wallTime: number | null;
	cpuTime?: number | null;
	headers?: Record<string, string>;
	clientIp?: string | null;
	url?: string;
	outcome?: string | null;
	responseContentType?: string | null;
	origin?: string | null;
	requestSize?: number | null;
	responseSize?: number | null;
}

export interface UnifiedLogMessage {
	message?: string;
	payload?: unknown;
	http?: HttpLogData;
}

export interface LogMetadata {
	source?: string;
	[key: string]: unknown;
}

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
	/** Optional metadata attached at ingestion time */
	metadata?: LogMetadata | null;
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
	/** Whether to show wall time after the message (for HTTP logs) */
	showWallTime?: boolean;
	/** Optional title for the header */
	title?: string;
	/** Whether to show the header */
	showHeader?: boolean;
	/** Whether runtime logs should default to worker-originated entries only */
	filterToWorkerLogsByDefault?: boolean;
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
		return `${method} ${String(status)} ${path}`;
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

/** Summary field for request URL (live logs) */
export const requestUrlField: SummaryField = {
	key: "request-url",
	width: "w-48",
	color: "text-blue-600 dark:text-blue-400",
	getValue: (log) => log.requestUrl,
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
	};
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

function isWorkerLog(log: LogEntry): boolean {
	return log.metadata?.source === "worker";
}

export function LogsViewer({
	logs,
	isLoading = false,
	autoScroll = true,
	emptyMessage = "No logs available",
	className = "h-[400px]",
	parseAnsi = false,
	summaryFields = [],
	showWallTime = false,
	title,
	showHeader = true,
	filterToWorkerLogsByDefault = false,
}: LogsViewerProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	const [showAllDebugLogs, setShowAllDebugLogs] = useState(false);

	const hasWorkerLogs = useMemo(() => logs.some(isWorkerLog), [logs]);
	const hasNonWorkerLogs = useMemo(
		() => logs.some((log) => !isWorkerLog(log)),
		[logs],
	);

	const displayedLogs = useMemo(() => {
		if (!filterToWorkerLogsByDefault || showAllDebugLogs || !hasWorkerLogs) {
			return logs;
		}

		return logs.filter(isWorkerLog);
	}, [filterToWorkerLogsByDefault, hasWorkerLogs, logs, showAllDebugLogs]);

	const showDebugToggle =
		filterToWorkerLogsByDefault && hasWorkerLogs && hasNonWorkerLogs;

	useEffect(() => {
		if (autoScroll && containerRef.current && displayedLogs.length > 0) {
			containerRef.current.scrollTop = containerRef.current.scrollHeight;
		}
	}, [displayedLogs, autoScroll]);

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

			if (field.onClick) {
				return (
					<button
						key={field.key}
						type="button"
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
				);
			}

			return (
				<span
					key={field.key}
					className={cn("shrink-0 truncate", field.width, colorClass)}
				>
					{displayValue}
				</span>
			);
		},
		[],
	);

	const renderLogEntry = useCallback(
		(log: LogEntry) => {
			const messageText = formatMessage(log.message);
			const httpData = getHttpData(log.message);
			const isHttpLog = !!httpData;
			const wallTime = httpData?.wallTime;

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

					{/* Message */}
					<span
						className={cn(
							"flex-1 break-all whitespace-pre-wrap",
							isHttpLog
								? "text-gray-700 dark:text-gray-300"
								: getLevelColor(log.level),
						)}
					>
						{parseAnsi ? <AnsiText>{messageText}</AnsiText> : messageText}
					</span>

					{/* Wall Time (optional, typically for HTTP logs) */}
					{showWallTime && wallTime !== null && wallTime !== undefined && (
						<span className="text-purple-600 dark:text-purple-400 shrink-0 ml-auto tabular-nums">
							{wallTime.toFixed(2)}ms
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
			showWallTime,
		],
	);

	const content = useMemo(() => {
		if (isLoading && displayedLogs.length === 0) {
			return (
				<div className="flex items-center justify-center h-full p-6">
					<div className="text-sm text-gray-500 dark:text-gray-400">
						Loading logs...
					</div>
				</div>
			);
		}

		if (displayedLogs.length === 0) {
			return (
				<div className="flex items-center justify-center h-full p-6">
					<div className="text-sm text-gray-500 dark:text-gray-400">
						{emptyMessage}
					</div>
				</div>
			);
		}

		return (
			<div className="space-y-0.5 p-3">{displayedLogs.map(renderLogEntry)}</div>
		);
	}, [isLoading, displayedLogs, emptyMessage, renderLogEntry]);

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

			{/* Header */}
			{showHeader && (
				<div className="relative z-10 px-6 py-4 border-b dark:border-white/[0.08] border-gray-200 dark:bg-white/[0.02] bg-gray-50/50">
					<div className="flex items-center justify-between gap-4">
						<h2 className="font-semibold text-sm tracking-wide text-gray-900 dark:text-white">
							{title ?? "Logs"}
							<span className="text-gray-500 dark:text-gray-500 ml-2 font-normal">
								({displayedLogs.length})
							</span>
						</h2>
						{showDebugToggle && (
							<label className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-400">
								<input
									type="checkbox"
									checked={showAllDebugLogs}
									onChange={(event) => {
										setShowAllDebugLogs(event.target.checked);
									}}
									className="rounded"
								/>
								Show all debug logs
							</label>
						)}
					</div>
				</div>
			)}
			{!showHeader && showDebugToggle && (
				<div className="relative z-10 px-3 pt-3">
					<label className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-400">
						<input
							type="checkbox"
							checked={showAllDebugLogs}
							onChange={(event) => {
								setShowAllDebugLogs(event.target.checked);
							}}
							className="rounded"
						/>
						Show all debug logs
					</label>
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
