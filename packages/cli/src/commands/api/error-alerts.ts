/* eslint-disable no-console */
import { Command, Option } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import type { paths } from "@/lib/api/v1.js";

type Settings =
	paths["/projects/{id}/error-alerts"]["get"]["responses"]["200"]["content"]["application/json"];
type IgnoreRule = Settings["config"]["ignoreRules"][number];
type History =
	paths["/projects/{id}/error-alerts/history"]["get"]["responses"]["200"]["content"]["application/json"];

const IGNORE_FIELDS = ["message", "stack", "path"] as const;
const SOURCES = [
	"worker",
	"cron",
	"workflow",
	"queue",
	"email",
	"auth",
	"deploy",
] as const satisfies readonly History["issues"][number]["source"][];

interface JsonOption {
	json?: boolean;
}

interface SetOptions extends JsonOption {
	enable?: boolean;
	disable?: boolean;
	dailyLimit?: string;
	recipient?: string[];
	ownerRecipients?: boolean;
	ignore?: string[];
	clearIgnore?: boolean;
}

function collect(value: string, previous: string[] = []): string[] {
	return [...previous, value];
}

/** `message:ResizeObserver*` → { field: "message", pattern: "ResizeObserver*" }. */
export function parseIgnoreRule(value: string): IgnoreRule {
	const separator = value.indexOf(":");
	const field = value.slice(0, separator);
	const pattern = value.slice(separator + 1);
	if (
		separator === -1 ||
		!(IGNORE_FIELDS as readonly string[]).includes(field) ||
		!pattern.trim()
	) {
		throw new Error(
			`Invalid ignore rule '${value}': use <message|stack|path>:<pattern>`,
		);
	}
	return { field: field as IgnoreRule["field"], pattern };
}

async function readSettings(projectId: string): Promise<Settings> {
	const client = await getApiClient();
	const result = await client.GET("/projects/{id}/error-alerts", {
		params: { path: { id: projectId } },
	});
	if (!result.data) {
		throw new ApiClientError(
			"Could not read error alert settings",
			result.response.status,
		);
	}
	return result.data;
}

function printSettings(settings: Settings, json?: boolean) {
	if (json) {
		console.log(JSON.stringify(settings));
		return;
	}
	const { config, usage, recipients } = settings;
	console.log(`Enabled:      ${config.enabled ? "yes" : "no"}`);
	console.log(
		`Email:        ${config.email.enabled ? "on" : "off"} → ${recipients.join(", ") || "(no verified recipients)"}${config.email.recipientUserIds.length ? "" : " (organization owners)"}`,
	);
	console.log(
		`Daily limit:  ${config.dailyLimit} (${usage.sentToday} sent today, resets ${usage.resetsAt})`,
	);
	console.log(`Ignore rules: ${config.ignoreRules.length ? "" : "none"}`);
	for (const rule of config.ignoreRules) {
		console.log(`  ${rule.field}:${rule.pattern}`);
	}
}

export function createErrorAlertsCommand(): Command {
	const command = new Command("error-alerts")
		.alias("alerts")
		.description(
			"Email alerts for new errors (changes need an organization owner or admin)",
		);

	command
		.command("get <projectId>")
		.description("Show the project's error alert settings")
		.option("--json", "Output as JSON")
		.action(async (projectId: string, options: JsonOption) => {
			printSettings(await readSettings(projectId), options.json);
		});

	command
		.command("set <projectId>")
		.description("Change the settings; anything not passed stays as it is")
		.addOption(new Option("--enable", "Turn alerts on").conflicts("disable"))
		.option("--disable", "Turn alerts off")
		.option("--daily-limit <n>", "Alert emails per UTC day, 1 to 10")
		.option(
			"--recipient <userId>",
			"Organization member to email (repeatable); replaces the list",
			collect,
		)
		.option("--owner-recipients", "Email the organization's owners")
		.option(
			"--ignore <field:pattern>",
			"Add an ignore rule, e.g. message:ResizeObserver* (repeatable)",
			collect,
		)
		.option("--clear-ignore", "Remove every ignore rule first")
		.option("--json", "Output as JSON")
		.action(async (projectId: string, options: SetOptions) => {
			const current = (await readSettings(projectId)).config;
			const dailyLimit =
				options.dailyLimit === undefined
					? current.dailyLimit
					: Number(options.dailyLimit);
			if (!Number.isInteger(dailyLimit)) {
				throw new Error("--daily-limit must be a whole number");
			}
			const client = await getApiClient();
			const { data, error, response } = await client.PUT(
				"/projects/{id}/error-alerts",
				{
					params: { path: { id: projectId } },
					body: {
						enabled: options.enable
							? true
							: options.disable
								? false
								: current.enabled,
						dailyLimit,
						ignoreRules: [
							...(options.clearIgnore ? [] : current.ignoreRules),
							...(options.ignore ?? []).map(parseIgnoreRule),
						],
						email: {
							enabled: current.email.enabled,
							recipientUserIds: options.ownerRecipients
								? []
								: (options.recipient ?? current.email.recipientUserIds),
						},
					},
				},
			);
			if (error || !data) {
				throw new ApiClientError(
					(error as { message?: string } | undefined)?.message ??
						"Could not update error alert settings",
					response.status,
				);
			}
			printSettings(data, options.json);
		});

	command
		.command("history <projectId>")
		.description(
			"New errors detected since alerts were enabled, from the worker, cron jobs, workflows, queues, inbound email, auth hooks and deploys",
		)
		.option("--limit <n>", "How many to show", "50")
		.addOption(
			new Option("--source <source>", "Only errors from this source").choices(
				SOURCES,
			),
		)
		.option("--json", "Output as JSON")
		.action(
			async (
				projectId: string,
				options: JsonOption & { limit: string; source?: string },
			) => {
				const client = await getApiClient();
				const result = await client.GET("/projects/{id}/error-alerts/history", {
					params: {
						path: { id: projectId },
						query: { limit: Number(options.limit) },
					},
				});
				if (!result.data) {
					throw new ApiClientError(
						"Could not read error alert history",
						result.response.status,
					);
				}
				const data = filterHistory(result.data, options.source);
				if (options.json) {
					console.log(JSON.stringify(data));
					return;
				}
				printHistory(data);
			},
		);

	command
		.command("test <projectId>")
		.description("Send a test alert email (counts toward the daily limit)")
		.option("--json", "Output as JSON")
		.action(async (projectId: string, options: JsonOption) => {
			const client = await getApiClient();
			const { data, error, response } = await client.POST(
				"/projects/{id}/error-alerts/test",
				{ params: { path: { id: projectId } } },
			);
			if (error || !data) {
				throw new ApiClientError(
					(error as { message?: string } | undefined)?.message ??
						"Could not send a test alert",
					response.status,
				);
			}
			if (options.json) {
				console.log(JSON.stringify(data));
				return;
			}
			console.log(
				`Test alert sent to ${data.recipients.join(", ")} (${data.sentToday} of ${data.dailyLimit} today)`,
			);
		});

	return command;
}

/** Only the issues from `source`, or all of them. */
export function filterHistory(data: History, source?: string): History {
	return source
		? { issues: data.issues.filter((issue) => issue.source === source) }
		: data;
}

function printHistory(data: History) {
	if (!data.issues.length) {
		console.log("No new errors detected yet.");
		return;
	}
	for (const issue of data.issues) {
		const title = issue.type ? `${issue.type}: ${issue.value}` : issue.value;
		console.log(
			`${issue.detectedAt}  ${issue.status.padEnd(12)}  ${issue.source.padEnd(8)}  ${title.slice(0, 100)}`,
		);
	}
}
