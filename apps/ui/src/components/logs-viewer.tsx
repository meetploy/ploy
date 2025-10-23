"use client";

import { useEffect, useRef } from "react";

import { AnsiText } from "@/components/ansi-text";

type LogLevel = "info" | "error" | "warning" | "log" | "warn" | "debug";

interface BaseLog {
	id: string;
	createdAt?: string;
	timestamp?: string;
	level: LogLevel;
	message?: string | unknown;
}

interface BuildLog extends BaseLog {
	command?: string | null;
}

interface LiveLog extends BaseLog {
	requestUrl: string;
}

interface RequestLog {
	id: string;
	createdAt?: string;
	timestamp?: string;
	method: string;
	path: string;
	statusCode: number | null;
	wallTime: number | null;
}

export type LogType = "build" | "live" | "request";

interface LogsViewerProps {
	logs: (BuildLog | LiveLog | RequestLog)[];
	type: LogType;
	isLoading?: boolean;
	autoScroll?: boolean;
	emptyMessage?: string;
	className?: string;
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
		if (!timestamp) {
			return "";
		}
		return new Date(timestamp).toLocaleTimeString();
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
				<AnsiText>{log.message ? String(log.message) : ""}</AnsiText>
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
				{log.message !== undefined
					? typeof log.message === "string"
						? log.message
						: JSON.stringify(log.message)
					: ""}
			</span>
		</div>
	);

	const renderRequestLog = (log: RequestLog) => (
		<div key={log.id} className="text-xs font-mono flex gap-3">
			<span className="text-gray-500 shrink-0 w-32">
				{formatTimestamp(log)}
			</span>
			<span
				className={`shrink-0 w-16 ${
					log.statusCode && log.statusCode >= 400
						? "text-red-400"
						: log.statusCode && log.statusCode >= 300
							? "text-yellow-400"
							: "text-green-400"
				}`}
			>
				{log.statusCode || "---"}
			</span>
			<span className="text-blue-400 shrink-0 w-12">{log.method}</span>
			<span className="text-gray-300 break-all">{log.path}</span>
			{log.wallTime !== null && (
				<span className="text-purple-400 shrink-0 ml-auto">
					{log.wallTime.toFixed(2)}ms
				</span>
			)}
		</div>
	);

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
