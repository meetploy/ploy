/* eslint-disable no-console */
import { createInterface } from "node:readline/promises";

import { Argument, Command } from "commander";

import { getApiClient } from "@/lib/api-client.js";

import {
	REQUEST_LOGS_CHANGE_SECONDS,
	requestLogsOffText,
} from "@meetploy/shared";

import type { paths } from "@/lib/api/v1.js";

type Setting =
	paths["/projects/{id}/request-log-setting"]["get"]["responses"]["200"]["content"]["application/json"];

interface JsonOption {
	json?: boolean;
}

interface SetOptions extends JsonOption {
	confirmRecordingStops?: boolean;
}

function refuse(message: string): never {
	console.error(`Error: ${message}`);
	process.exit(1);
}

function messageOf(error: unknown, fallback: string): string {
	return (error as { message?: string } | undefined)?.message ?? fallback;
}

async function readSetting(projectId: string): Promise<Setting> {
	const client = await getApiClient();
	const { data, error } = await client.GET(
		"/projects/{id}/request-log-setting",
		{ params: { path: { id: projectId } } },
	);
	return (
		data ?? refuse(messageOf(error, "Could not read the request logs setting"))
	);
}

function printSetting(setting: Setting, json?: boolean) {
	if (json) {
		console.log(JSON.stringify(setting));
		return;
	}
	console.log(`Request logs: ${setting.requestLogs}`);
	if (setting.appliesAt) {
		console.log(`Takes effect: by ${setting.appliesAt}`);
	}
	for (const change of setting.changes) {
		console.log(
			`  ${change.createdAt}  ${change.oldValue} → ${change.newValue}  ${change.user?.name ?? "(deleted user)"}`,
		);
	}
}

/** All of it on stderr, so that --json stays valid. */
async function confirmOff(setting: Setting, options: SetOptions) {
	const { summary, items } = requestLogsOffText(setting.retentionDays);
	console.error(summary);
	for (const item of items) {
		console.error(`  - ${item.label}: ${item.text}`);
	}
	console.error(
		`A change takes up to ${REQUEST_LOGS_CHANGE_SECONDS} seconds to take effect.`,
	);
	if (options.confirmRecordingStops) {
		return;
	}
	if (!process.stdin.isTTY) {
		refuse("Nothing was changed. Confirm with --confirm-recording-stops");
	}
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	const answer = await rl.question(
		"Stop recording the requests of this project? Type yes to confirm: ",
	);
	rl.close();
	if (answer.trim() !== "yes") {
		refuse("Not confirmed. Nothing was changed.");
	}
}

async function setRequestLogs(
	projectId: string,
	value: "full" | "off",
	options: SetOptions,
) {
	const current = await readSetting(projectId);
	if (current.requestLogs === value) {
		printSetting(current, options.json);
		return;
	}
	if (value === "off" && !current.available) {
		refuse("Request logs cannot be turned off on this installation yet");
	}
	if (value === "off") {
		await confirmOff(current, options);
	}
	const client = await getApiClient();
	const { data, error } = await client.PATCH(
		"/projects/{id}/request-log-setting",
		{
			params: { path: { id: projectId } },
			body:
				value === "off"
					? { requestLogs: value, confirmRecordingStops: true }
					: { requestLogs: value },
		},
	);
	printSetting(
		data ??
			refuse(messageOf(error, "Could not change the request logs setting")),
		options.json,
	);
}

export function createRequestLogsCommand(): Command {
	const command = new Command("request-logs").description(
		"Whether requests are recorded or only counted (changes need an organization owner or admin)",
	);
	command
		.command("get <projectId>")
		.description("Show the setting and who changed it")
		.option("--json", "Output as JSON")
		.action(async (projectId: string, options: JsonOption) => {
			printSetting(await readSetting(projectId), options.json);
		});
	command
		.command("set")
		.description(
			"Record requests in full, or only count them from now on. Nothing stored is deleted",
		)
		.argument("<projectId>")
		.addArgument(new Argument("<value>").choices(["full", "off"]))
		.option(
			"--confirm-recording-stops",
			"Confirm turning request logs off without being asked",
		)
		.option("--json", "Output as JSON")
		.action(setRequestLogs);
	return command;
}
