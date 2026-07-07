/**
 * Logs subcommand for API
 *
 * Usage: ploy api logs <projectId> [options]
 *
 * Views recent runtime, request, or build logs for a project.
 * Defaults to the latest deployment; use --deployment to target another.
 */

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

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

export interface LogsCommandOptions {
	projectId?: string;
	type?: LogType;
	since?: TimeRange;
	level?: string;
	deploymentId?: string;
	traceId?: string;
	limit?: number;
	json?: boolean;
}

export function printLogsHelp() {
	console.log("Usage: ploy api logs <projectId> [options]");
	console.log("");
	console.log("View recent logs for a project via the Ploy API");
	console.log("");
	console.log(
		"By default, shows runtime logs of the project's latest deployment,",
	);
	console.log("newest entries last. Use --since to focus on a time window.");
	console.log("");
	console.log("Options:");
	console.log(
		"  --since <range>      Only show logs from the given time window",
	);
	console.log(`                       One of: ${TIME_RANGES.join(", ")}`);
	console.log(
		"  --type <type>        Log type: live (runtime, default), request, build",
	);
	console.log("  --level <level>      Filter by log level");
	console.log(
		`                       live: ${LIVE_LOG_LEVELS.join(", ")} / build: ${BUILD_LOG_LEVELS.join(", ")}`,
	);
	console.log(
		"  --deployment <id>    Show logs for a specific deployment (default: latest)",
	);
	console.log("  --trace <id>         Filter by trace ID (live/request logs)");
	console.log(
		"  --limit <n>          Maximum number of log lines (default: 100, max: 1000)",
	);
	console.log(
		"  --json               Output as JSON (useful for scripts and agents)",
	);
	console.log("  -h, --help           Show this help message");
	console.log("");
	console.log("Examples:");
	console.log("  ploy api logs proj123");
	console.log("  ploy api logs proj123 --since 5m");
	console.log("  ploy api logs proj123 --since 1h --level error");
	console.log("  ploy api logs proj123 --type request --since 30m");
	console.log("  ploy api logs proj123 --type build --deployment dep123");
	console.log("  ploy api logs proj123 --since 5m --json");
	console.log("");
	console.log("Run 'ploy api project list' to discover project IDs.");
}

export function parseLogsArgs(args: string[]): LogsCommandOptions {
	const options: LogsCommandOptions = {};

	if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
		printLogsHelp();
		process.exit(0);
	}

	const positionals: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "--since") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --since requires a value (e.g. --since 5m)");
				process.exit(1);
			}
			if (!TIME_RANGES.includes(nextArg as TimeRange)) {
				console.error(`Error: Invalid --since value '${nextArg}'`);
				console.error("");
				console.error(`Valid values: ${TIME_RANGES.join(", ")}`);
				process.exit(1);
			}
			options.since = nextArg as TimeRange;
			i++;
		} else if (arg === "--type") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --type requires a value");
				process.exit(1);
			}
			const normalized = nextArg === "requests" ? "request" : nextArg;
			if (!LOG_TYPES.includes(normalized as LogType)) {
				console.error(`Error: Invalid --type value '${nextArg}'`);
				console.error("");
				console.error(`Valid values: ${LOG_TYPES.join(", ")}`);
				process.exit(1);
			}
			options.type = normalized as LogType;
			i++;
		} else if (arg === "--level") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --level requires a value");
				process.exit(1);
			}
			options.level = nextArg;
			i++;
		} else if (arg === "--deployment") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --deployment requires a value");
				process.exit(1);
			}
			options.deploymentId = nextArg;
			i++;
		} else if (arg === "--trace") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --trace requires a value");
				process.exit(1);
			}
			options.traceId = nextArg;
			i++;
		} else if (arg === "--limit") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --limit requires a number");
				process.exit(1);
			}
			const limit = parseInt(nextArg, 10);
			if (Number.isNaN(limit) || limit <= 0) {
				console.error("Error: --limit requires a positive number");
				process.exit(1);
			}
			options.limit = limit;
			i++;
		} else if (arg === "--json") {
			options.json = true;
		} else if (arg === "-h" || arg === "--help") {
			printLogsHelp();
			process.exit(0);
		} else {
			positionals.push(arg);
		}
	}

	options.projectId = positionals[0];

	return options;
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
	options: LogsCommandOptions,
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
					deploymentId: options.deploymentId,
					traceId: options.traceId,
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
	options: LogsCommandOptions,
): Promise<void> {
	const client = await getApiClient();
	const { data, error, response } = (await client.GET(
		"/projects/{id}/request-logs",
		{
			params: {
				path: { id: projectId },
				query: {
					timeRange: options.since,
					deploymentId: options.deploymentId,
					traceId: options.traceId,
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

	if (options.json) {
		console.log(JSON.stringify(data.logs, null, 2));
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

	printTruncationHint(data.logs.length, data.total);
}

async function showBuildLogs(
	projectId: string,
	options: LogsCommandOptions,
): Promise<void> {
	const client = await getApiClient();
	const { data, error, response } = (await client.GET(
		"/projects/{id}/build-logs",
		{
			params: {
				path: { id: projectId },
				query: {
					level: options.level as BuildLogLevel | undefined,
					deploymentId: options.deploymentId,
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

function noLogsMessage(typeLabel: string, options: LogsCommandOptions): string {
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

export async function logsCommand(options: LogsCommandOptions): Promise<void> {
	const { projectId } = options;

	if (!projectId) {
		console.error("Error: Project ID is required");
		console.error("");
		console.error("Usage: ploy api logs <projectId> [options]");
		console.error("");
		console.error("Run 'ploy api project list' to see available project IDs.");
		process.exit(1);
	}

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
