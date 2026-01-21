"use client";

import { useEffect, useRef } from "react";

import { AnsiText } from "@/components/ansi-text";
import { formatLogTime } from "@/lib/utils";

type LogLevel = "info" | "error" | "warning" | "log" | "warn" | "debug";

interface HttpLogData {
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

interface UnifiedLogMessage {
	message?: string;
	payload?: unknown;
	http?: HttpLogData;
}

interface BaseLog {
	id: string;
	createdAt?: string;
	timestamp?: string;
	level: LogLevel;
	message?: UnifiedLogMessage;
}

interface BuildLog extends BaseLog {
	command?: string | null;
}

interface LiveLog extends BaseLog {
	requestUrl: string;
}

type RequestLog = BaseLog;

export type LogType = "build" | "live" | "request";

interface LogsViewerProps {
	logs: (BuildLog | LiveLog | RequestLog)[];
	type: LogType;
	isLoading?: boolean;
	autoScroll?: boolean;
	emptyMessage?: string;
	className?: string;
}

function formatUnifiedMessage(message?: UnifiedLogMessage): string {
	if (!message) {
		return "";
	}

	if (message.message !== undefined) {
		if (message.payload !== undefined) {
			return `${message.message} ${JSON.stringify(message.payload)}`;
		}
		return message.message;
	}

	if (message.payload !== undefined) {
		return JSON.stringify(message.payload);
	}

	return "";
}

export function LogsViewer({
	logs,
	type,
	isLoading = false,
	autoScroll = true,
	emptyMessage = "No logs available",
	className = "max-h-[250px]",
}: LogsViewerProps) {
	const containerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (autoScroll && containerRef.current && logs.length > 0) {
			containerRef.current.scrollTop = containerRef.current.scrollHeight;
		}
	}, [logs, autoScroll]);

	const getLevelColor = (level: LogLevel): string => {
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
	};

	const formatTimestamp = (log: BuildLog | LiveLog | RequestLog): string => {
		const timestamp = log.timestamp || log.createdAt;
		return formatLogTime(timestamp);
	};

	const renderBuildLog = (log: BuildLog) => (
		<div key={log.id} className="text-xs font-mono flex gap-3">
			<span className="text-gray-500 shrink-0 w-32">
				{formatTimestamp(log)}
			</span>
			{log.command && (
				<span className="text-blue-400 shrink-0 w-40 truncate">
					[{log.command}]
				</span>
			)}
			<span className={`break-all ${getLevelColor(log.level)}`}>
				<AnsiText>{formatUnifiedMessage(log.message)}</AnsiText>
			</span>
		</div>
	);

	const renderLiveLog = (log: LiveLog) => (
		<div key={log.id} className="text-xs font-mono flex gap-3">
			<span className="text-gray-500 shrink-0 w-32">
				{formatTimestamp(log)}
			</span>
			<span className="text-blue-400 shrink-0 w-48 truncate">
				{log.requestUrl}
			</span>
			<span className={`break-all ${getLevelColor(log.level)}`}>
				{formatUnifiedMessage(log.message)}
			</span>
		</div>
	);

	const renderRequestLog = (log: RequestLog) => {
		const http = log.message?.http;
		if (!http) {
			return null;
		}

		return (
			<div key={log.id} className="text-xs font-mono flex gap-3">
				<span className="text-gray-500 shrink-0 w-32">
					{formatTimestamp(log)}
				</span>
				<span
					className={`shrink-0 w-16 ${
						http.statusCode && http.statusCode >= 400
							? "text-red-400"
							: http.statusCode && http.statusCode >= 300
								? "text-yellow-400"
								: "text-green-400"
					}`}
				>
					{http.statusCode || "---"}
				</span>
				<span className="text-blue-400 shrink-0 w-12">{http.method}</span>
				<span className="text-gray-300 break-all">{http.path}</span>
				{http.wallTime !== null && (
					<span className="text-purple-400 shrink-0 ml-auto">
						{http.wallTime.toFixed(2)}ms
					</span>
				)}
			</div>
		);
	};

	const renderLog = (log: BuildLog | LiveLog | RequestLog) => {
		switch (type) {
			case "build":
				return renderBuildLog(log as BuildLog);
			case "live":
				return renderLiveLog(log as LiveLog);
			case "request":
				return renderRequestLog(log as RequestLog);
		}
	};

	if (isLoading && logs.length === 0) {
		return (
			<div
				className={`bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto overflow-y-auto ${className}`}
			>
				<div className="text-sm text-gray-400">Loading logs...</div>
			</div>
		);
	}

	if (logs.length === 0) {
		return (
			<div
				className={`bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto overflow-y-auto ${className}`}
			>
				<div className="text-sm text-gray-400">{emptyMessage}</div>
			</div>
		);
	}

	return (
		<div
			ref={containerRef}
			className={`bg-gray-900 dark:bg-gray-950 rounded-lg p-4 overflow-x-auto overflow-y-auto ${className}`}
		>
			<div className="space-y-1">{logs.map(renderLog)}</div>
		</div>
	);
}
