/**
 * Logs subcommand for API
 *
 * Views recent runtime, request, or build logs for a project.
 * Defaults to the latest deployment; use --deployment to target another.
 */

import { Command, InvalidArgumentError, Option } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";
import { parsePositiveInt } from "@/lib/cli.js";

import type { paths } from "@/lib/api/v1.js";

type LiveLogsResponse =
	paths["/projects/{id}/live-logs"]["get"]["responses"]["200"]["content"]["application/json"];
type RequestLogsResponse =
	paths["/projects/{id}/request-logs"]["get"]["responses"]["200"]["content"]["application/json"];
type BuildLogsResponse =
	paths["/projects/{id}/build-logs"]["get"]["responses"]["200"]["content"]["application/json"];

type TimeRange = NonNullable<
	NonNullable<
		paths["/projects/{id}/live-logs"]["get"]["parameters"]["query"]
	>["timeRange"]
>;
type LiveLogLevel = NonNullable<
	NonNullable<
		paths["/projects/{id}/live-logs"]["get"]["parameters"]["query"]
	>["level"]
>;
type BuildLogLevel = NonNullable<
	NonNullable<
		paths["/projects/{id}/build-logs"]["get"]["parameters"]["query"]
	>["level"]
>;
type LogMessage = LiveLogsResponse["logs"][number]["message"];

const TIME_RANGES: TimeRange[] = [
	"30s",
	"1m",
	"2m",
	"5m",
	"30m",
	"1h",
	"4h",
	"12h",
	"24h",
	"7d",
	"30d",
];

const LIVE_LOG_LEVELS: LiveLogLevel[] = [
	"log",
	"warn",
	"error",
	"info",
	"debug",
	"trace",
];

const BUILD_LOG_LEVELS: BuildLogLevel[] = ["info", "error", "warning"];

const LOG_TYPES = ["live", "request", "build"] as const;
type LogType = (typeof LOG_TYPES)[number];

export interface LogsOptions {
	type?: LogType;
	since?: TimeRange;
	level?: string;
	deployment?: string;
	trace?: string;
	limit?: number;
	json?: boolean;
}

function parseLogType(value: string): LogType {
	const normalized = value === "requests" ? "request" : value;
	if (!LOG_TYPES.includes(normalized as LogType)) {
		throw new InvalidArgumentError(`Valid values: ${LOG_TYPES.join(", ")}.`);
	}
	return normalized as LogType;
}

export function createLogsCommand(): Command {
	return new Command("logs")
		.alias("log")
		.description("View recent runtime/request/build logs for a project")
		.argument("<projectId>", "Project ID (see 'ploy api project list')")
		.addOption(
			new Option(
				"--since <range>",
				"Only show logs from the given time window",
			).choices(TIME_RANGES),
		)
		.option(
			"--type <type>",
			"Log type: live (runtime, default), request, build",
			parseLogType,
		)
		.option(
			"--level <level>",
			`Filter by log level (live: ${LIVE_LOG_LEVELS.join(", ")} / build: ${BUILD_LOG_LEVELS.join(", ")})`,
		)
		.option(
			"--deployment <id>",
			"Show logs for a specific deployment (default: latest)",
		)
		.option("--trace <id>", "Filter by trace ID (live/request logs)")
		.option(
			"--limit <n>",
			"Maximum number of log lines (default: 100, max: 1000)",
			parsePositiveInt,
		)
		.option("--json", "Output as JSON (useful for scripts and agents)")
		.addHelpText(
			"after",
			[
				"",
				"By default, shows runtime logs of the project's latest deployment,",
				"newest entries last. Use --since to focus on a time window.",
				"",
				"Examples:",
				"  ploy api logs proj123",
				"  ploy api logs proj123 --since 5m",
				"  ploy api logs proj123 --since 1h --level error",
				"  ploy api logs proj123 --type request --since 30m",
				"  ploy api logs proj123 --type build --deployment dep123",
				"  ploy api logs proj123 --since 5m --json",
				"",
				"Run 'ploy api project list' to discover project IDs.",
			].join("\n"),
		)
		.action(async (projectId: string, options: LogsOptions) => {
			await showLogs(projectId, options);
		});
}

function validateLevel(
	type: LogType,
	level: string | undefined,
): string | undefined {
	if (!level) {
		return undefined;
	}
	if (type === "request") {
		console.error("Error: --level is not supported for request logs");
		process.exit(1);
	}
	const validLevels: string[] =
		type === "build" ? BUILD_LOG_LEVELS : LIVE_LOG_LEVELS;
	if (!validLevels.includes(level)) {
		console.error(`Error: Invalid --level value '${level}' for ${type} logs`);
		console.error("");
		console.error(`Valid values: ${validLevels.join(", ")}`);
		process.exit(1);
	}
	return level;
}

function formatMessage(message: LogMessage): string {
	if (message.http) {
		const http = message.http;
		const status = http.statusCode ?? "-";
		const wallTime = http.wallTime !== null ? ` ${http.wallTime}ms` : "";
		return `${http.method} ${http.path} ${status}${wallTime}`;
	}
	if (message.message !== undefined) {
		return message.message;
	}
	if (message.payload !== undefined) {
		return JSON.stringify(message.payload);
	}
	return "";
}

function formatTimestamp(timestamp: string, includeDate: boolean): string {
	const date = new Date(timestamp);
	return includeDate ? date.toLocaleString() : date.toLocaleTimeString();
}

function formatLevel(level: string): string {
	const label = level.toUpperCase().padEnd(5);

	// Avoid emitting ANSI color codes when stdout is not a TTY (e.g., when piped)
	if (!process.stdout.isTTY) {
		return label;
	}

	const levelColors: Record<string, string> = {
		error: "\x1b[31m", // red
		warn: "\x1b[33m", // yellow
		warning: "\x1b[33m", // yellow
		debug: "\x1b[90m", // gray
		trace: "\x1b[90m", // gray
	};

	const color = levelColors[level];
	return color ? `${color}${label}\x1b[0m` : label;
}

function includeDateInTimestamps(since: TimeRange | undefined): boolean {
	// Logs can span multiple days without a window or with a multi-day window
	return !since || since === "7d" || since === "30d";
}

async function showLiveLogs(
	projectId: string,
	options: LogsOptions,
): Promise<void> {
	const client = await getApiClient();
	const { data, error, response } = (await client.GET(
		"/projects/{id}/live-logs",
		{
			params: {
				path: { id: projectId },
				query: {
					timeRange: options.since,
					level: options.level as LiveLogLevel | undefined,
					deploymentId: options.deployment,
					traceId: options.trace,
					limit: options.limit?.toString(),
				},
			},
		},
	)) as {
		data?: LiveLogsResponse;
		error?: { message?: string };
		response: Response;
	};

	if (error || !data) {
		throw new ApiClientError(
			error?.message ?? "Failed to fetch logs",
			response.status,
		);
	}

	if (options.json) {
		console.log(JSON.stringify(data.logs, null, 2));
		return;
	}

	if (data.logs.length === 0) {
		console.log(noLogsMessage("runtime", options));
		return;
	}

	const includeDate = includeDateInTimestamps(options.since);
	for (const log of data.logs) {
		const timestamp = formatTimestamp(log.timestamp, includeDate);
		console.log(
			`${timestamp} ${formatLevel(log.level)} ${formatMessage(log.message)}`,
		);
	}

	printTruncationHint(data.logs.length, data.total);
}

async function showRequestLogs(
	projectId: string,
	options: LogsOptions,
): Promise<void> {
	const client = await getApiClient();
	const { data, error, response } = (await client.GET(
		"/projects/{id}/request-logs",
		{
			params: {
				path: { id: projectId },
				query: {
					timeRange: options.since,
					deploymentId: options.deployment,
					traceId: options.trace,
					limit: options.limit?.toString(),
				},
			},
		},
	)) as {
		data?: RequestLogsResponse;
		error?: { message?: string };
		response: Response;
	};

	if (error || !data) {
		throw new ApiClientError(
			error?.message ?? "Failed to fetch logs",
			response.status,
		);
	}

	if (data.requestLogs === "off") {
		// Not on stdout, which stays valid JSON with --json.
		console.error("Request logs are off for this project.");
	}

	if (options.json) {
		console.log(JSON.stringify(data.logs, null, 2));
		return;
	}

	if (data.requestLogs === "off") {
		return;
	}

	if (data.logs.length === 0) {
		console.log(noLogsMessage("request", options));
		return;
	}

	const includeDate = includeDateInTimestamps(options.since);
	for (const log of data.logs) {
		const timestamp = formatTimestamp(log.timestamp, includeDate);
		console.log(`${timestamp} ${formatMessage(log.message)}`);
	}

	printTruncationHint(data.logs.length, data.total ?? 0);
}

async function showBuildLogs(
	projectId: string,
	options: LogsOptions,
): Promise<void> {
	const client = await getApiClient();
	const { data, error, response } = (await client.GET(
		"/projects/{id}/build-logs",
		{
			params: {
				path: { id: projectId },
				query: {
					level: options.level as BuildLogLevel | undefined,
					deploymentId: options.deployment,
					limit: options.limit?.toString(),
				},
			},
		},
	)) as {
		data?: BuildLogsResponse;
		error?: { message?: string };
		response: Response;
	};

	if (error || !data) {
		throw new ApiClientError(
			error?.message ?? "Failed to fetch logs",
			response.status,
		);
	}

	if (options.json) {
		console.log(JSON.stringify(data.logs, null, 2));
		return;
	}

	if (data.logs.length === 0) {
		console.log(noLogsMessage("build", options));
		return;
	}

	for (const log of data.logs) {
		const timestamp = formatTimestamp(log.createdAt, true);
		const prefix = log.command ? `[${log.command}] ` : "";
		console.log(
			`${timestamp} ${formatLevel(log.level)} ${prefix}${formatMessage(log.message)}`,
		);
	}

	printTruncationHint(data.logs.length, data.total);
}

function noLogsMessage(typeLabel: string, options: LogsOptions): string {
	const window = options.since ? ` in the last ${options.since}` : "";
	return `No ${typeLabel} logs found${window}.`;
}

function printTruncationHint(shown: number, total: number): void {
	if (total > shown) {
		console.log("");
		console.log(
			`Showing ${shown} of ${total} logs. Use --limit to fetch more or narrow the window with --since.`,
		);
	}
}

export async function showLogs(
	projectId: string,
	options: LogsOptions,
): Promise<void> {
	const type: LogType = options.type ?? "live";
	options.level = validateLevel(type, options.level);

	try {
		switch (type) {
			case "live":
				await showLiveLogs(projectId, options);
				break;
			case "request":
				await showRequestLogs(projectId, options);
				break;
			case "build":
				await showBuildLogs(projectId, options);
				break;
		}
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error(
					"The project was not found. Run 'ploy api project list' to see available project IDs.",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}
