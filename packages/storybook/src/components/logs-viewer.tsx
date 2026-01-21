"use client";

import { useMemo, useEffect, useRef, useCallback } from "react";

import { cn, formatLogTime } from "@/lib/utils";

// ============================================================================
// Types
// ============================================================================

export type LogLevel = "info" | "error" | "warning" | "log" | "warn" | "debug";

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

export interface LogEntry {
	id: string;
	createdAt?: string;
	timestamp?: string;
	level: LogLevel;
	message?: UnifiedLogMessage;
	/** Build command (for build logs) */
	command?: string | null;
	/** Request URL (for live logs) */
	requestUrl?: string;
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
}

// ============================================================================
// ANSI Text Parser
// ============================================================================

const ANSI_COLORS: Record<string, string> = {
	// Foreground colors
	"30": "text-gray-900",
	"31": "text-red-500",
	"32": "text-green-500",
	"33": "text-yellow-500",
	"34": "text-blue-500",
	"35": "text-purple-500",
	"36": "text-cyan-500",
	"37": "text-gray-300",
	"90": "text-gray-500",
	"91": "text-red-400",
	"92": "text-green-400",
	"93": "text-yellow-400",
	"94": "text-blue-400",
	"95": "text-purple-400",
	"96": "text-cyan-400",
	"97": "text-white",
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

const MAX_PAYLOAD_PREVIEW_LENGTH = 80;

/**
 * Formats a unified log message for display.
 * Priority: .message -> .payload?.message -> first chars of stringified .payload
 * For HTTP logs: generates "METHOD STATUS PATH" message
 */
function formatMessage(logMessage?: UnifiedLogMessage): string {
	if (!logMessage) {
		return "";
	}

	// For HTTP request logs, generate message from HTTP data
	if (logMessage.http) {
		const { method, statusCode, path } = logMessage.http;
		const status = statusCode ?? "---";
		return `${method} ${status} ${path}`;
	}

	// Primary: use .message if available
	if (logMessage.message !== undefined && logMessage.message !== null) {
		return logMessage.message;
	}

	// Fallback: check for .payload?.message
	if (
		logMessage.payload !== undefined &&
		logMessage.payload !== null &&
		typeof logMessage.payload === "object"
	) {
		const payload = logMessage.payload as Record<string, unknown>;
		if (typeof payload.message === "string") {
			return payload.message;
		}
	}

	// Final fallback: stringify payload with truncation
	if (logMessage.payload !== undefined && logMessage.payload !== null) {
		const stringified = JSON.stringify(logMessage.payload);
		if (stringified.length > MAX_PAYLOAD_PREVIEW_LENGTH) {
			return stringified.substring(0, MAX_PAYLOAD_PREVIEW_LENGTH) + "...";
		}
		return stringified;
	}

	return "";
}

// ============================================================================
// Component
// ============================================================================

function getLevelColor(level: LogLevel): string {
	switch (level) {
		case "error":
			return "text-red-400";
		case "warning":
		case "warn":
			return "text-yellow-400";
		case "info":
		case "log":
		case "debug":
		default:
			return "text-gray-300";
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
		return "text-red-400";
	}
	if (statusCode >= 400) {
		return "text-red-400";
	}
	if (statusCode >= 300) {
		return "text-yellow-400";
	}
	return "text-green-400";
}

/** Summary field for HTTP status code */
export const httpStatusField: SummaryField = {
	key: "http-status",
	width: "w-10",
	getValue: (log) => log.message?.http?.statusCode,
	getColor: (value) => getHttpStatusColor(value as number | null | undefined),
	format: (value) =>
		value !== null && value !== undefined ? String(value) : "---",
};

/** Summary field for HTTP method */
export const httpMethodField: SummaryField = {
	key: "http-method",
	width: "w-12",
	color: "text-blue-400",
	getValue: (log) => log.message?.http?.method,
};

/** Summary field for build command */
export const buildCommandField: SummaryField = {
	key: "build-command",
	width: "w-40",
	color: "text-blue-400",
	getValue: (log) => log.command,
	format: (value) => (value ? `[${value}]` : ""),
};

/** Summary field for request URL (live logs) */
export const requestUrlField: SummaryField = {
	key: "request-url",
	width: "w-48",
	color: "text-blue-400",
	getValue: (log) => log.requestUrl,
};

export function LogsViewer({
	logs,
	isLoading = false,
	autoScroll = true,
	emptyMessage = "No logs available",
	className = "max-h-[250px]",
	parseAnsi = false,
	summaryFields = [],
	showWallTime = false,
}: LogsViewerProps) {
	const containerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (autoScroll && containerRef.current && logs.length > 0) {
			containerRef.current.scrollTop = containerRef.current.scrollHeight;
		}
	}, [logs, autoScroll]);

	const formatTimestamp = useCallback((log: LogEntry): string => {
		const timestamp = log.timestamp || log.createdAt;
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
				: field.color || "text-gray-300";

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
			const isHttpLog = !!log.message?.http;
			const wallTime = log.message?.http?.wallTime;

			return (
				<div key={log.id} className="text-xs font-mono flex gap-3">
					{/* Timestamp */}
					<span className="text-gray-500 shrink-0 w-32">
						{formatTimestamp(log)}
					</span>

					{/* Summary Fields */}
					{summaryFields.map((field) => renderSummaryField(log, field))}

					{/* Message */}
					<span
						className={cn(
							"break-all",
							isHttpLog ? "text-gray-300" : getLevelColor(log.level),
						)}
					>
						{parseAnsi ? <AnsiText>{messageText}</AnsiText> : messageText}
					</span>

					{/* Wall Time (optional, typically for HTTP logs) */}
					{showWallTime && wallTime !== null && wallTime !== undefined && (
						<span className="text-purple-400 shrink-0 ml-auto">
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

	if (isLoading && logs.length === 0) {
		return (
			<div
				className={cn(
					"bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto overflow-y-auto",
					className,
				)}
			>
				<div className="text-sm text-gray-400">Loading logs...</div>
			</div>
		);
	}

	if (logs.length === 0) {
		return (
			<div
				className={cn(
					"bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto overflow-y-auto",
					className,
				)}
			>
				<div className="text-sm text-gray-400">{emptyMessage}</div>
			</div>
		);
	}

	return (
		<div
			ref={containerRef}
			className={cn(
				"bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto overflow-y-auto",
				className,
			)}
		>
			<div className="space-y-1">{logs.map(renderLogEntry)}</div>
		</div>
	);
}
