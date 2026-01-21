"use client";

import { useMemo, useEffect, useRef } from "react";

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

export interface LogsViewerProps {
	logs: LogEntry[];
	isLoading?: boolean;
	autoScroll?: boolean;
	emptyMessage?: string;
	className?: string;
	/** Whether to parse ANSI escape codes in messages (for build logs) */
	parseAnsi?: boolean;
	/** Whether to show the command column (for build logs) */
	showCommand?: boolean;
	/** Whether to show the request URL column (for live logs) */
	showRequestUrl?: boolean;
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

function getHttpStatusColor(statusCode: number | null): string {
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

export function LogsViewer({
	logs,
	isLoading = false,
	autoScroll = true,
	emptyMessage = "No logs available",
	className = "max-h-[250px]",
	parseAnsi = false,
	showCommand = false,
	showRequestUrl = false,
}: LogsViewerProps) {
	const containerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (autoScroll && containerRef.current && logs.length > 0) {
			containerRef.current.scrollTop = containerRef.current.scrollHeight;
		}
	}, [logs, autoScroll]);

	const formatTimestamp = (log: LogEntry): string => {
		const timestamp = log.timestamp || log.createdAt;
		return formatLogTime(timestamp);
	};

	const renderLogEntry = (log: LogEntry) => {
		const http = log.message?.http;
		const messageText = formatMessage(log.message);
		const isHttpLog = !!http;

		return (
			<div key={log.id} className="text-xs font-mono flex gap-3">
				{/* Timestamp */}
				<span className="text-gray-500 shrink-0 w-32">
					{formatTimestamp(log)}
				</span>

				{/* HTTP Status Code (for request logs) */}
				{isHttpLog && (
					<span
						className={cn("shrink-0 w-16", getHttpStatusColor(http.statusCode))}
					>
						{http.statusCode || "---"}
					</span>
				)}

				{/* HTTP Method (for request logs) */}
				{isHttpLog && (
					<span className="text-blue-400 shrink-0 w-12">{http.method}</span>
				)}

				{/* Command (for build logs) */}
				{showCommand && log.command && (
					<span className="text-blue-400 shrink-0 w-40 truncate">
						[{log.command}]
					</span>
				)}

				{/* Request URL (for live logs) */}
				{showRequestUrl && log.requestUrl && (
					<span className="text-blue-400 shrink-0 w-48 truncate">
						{log.requestUrl}
					</span>
				)}

				{/* Message */}
				<span
					className={cn(
						"break-all",
						isHttpLog ? "text-gray-300" : getLevelColor(log.level),
					)}
				>
					{parseAnsi ? <AnsiText>{messageText}</AnsiText> : messageText}
				</span>

				{/* Wall Time (for request logs) */}
				{isHttpLog && http.wallTime !== null && (
					<span className="text-purple-400 shrink-0 ml-auto">
						{http.wallTime.toFixed(2)}ms
					</span>
				)}
			</div>
		);
	};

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
