/* eslint-disable no-console */
import { createInterface } from "node:readline/promises";

import { Argument, Command } from "commander";

import { getApiClient } from "@/lib/api-client.js";

import {
	REQUEST_LOGS_CHANGE_SECONDS,
	REQUEST_LOGS_OFF_SECTIONS,
	REQUEST_LOGS_OFF_SUMMARY,
} from "@meetploy/shared";

import type { paths } from "@/lib/api/v1.js";

type Setting =
	paths["/projects/{id}/request-log-setting"]["get"]["responses"]["200"]["content"]["application/json"];

interface JsonOption {
	json?: boolean;
}

interface SetOptions extends JsonOption {
	deleteStoredRequestData?: string;
	turnOffAnalytics?: boolean;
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
	if (setting.cleanup) {
		const { status, rows, completedAt, lastError } = setting.cleanup;
		console.log(
			`Deletion of stored request data: ${status}${completedAt ? ` at ${completedAt}` : ""}, ${rows} entries`,
		);
		if (lastError) {
			console.log(`  ${lastError}`);
		}
	}
	for (const change of setting.changes) {
		console.log(
			`  ${change.createdAt}  ${change.oldValue} → ${change.newValue}  ${change.user?.name ?? "(deleted user)"}`,
		);
	}
}

/** Everything the dashboard shows as well. On stderr, so --json stays valid. */
function printConsequences(analytics: string) {
	console.error(REQUEST_LOGS_OFF_SUMMARY);
	for (const section of REQUEST_LOGS_OFF_SECTIONS) {
		console.error(`\n${section.title}`);
		for (const item of section.items) {
			console.error(`  - ${item.label}: ${item.text}`);
		}
	}
	console.error(
		`\nA change takes up to ${REQUEST_LOGS_CHANGE_SECONDS} seconds to take effect.`,
	);
	if (analytics) {
		console.error(
			`This project uses ${analytics} analytics, which is turned off too.`,
		);
	}
	console.error("");
}

async function ask(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		return (await rl.question(question)).trim();
	} finally {
		rl.close();
	}
}

async function confirmOff(setting: Setting, options: SetOptions) {
	const analytics = setting.analyticsInUse.join(" and ");
	printConsequences(analytics);
	const flags = [
		options.deleteStoredRequestData === undefined &&
			"--delete-stored-request-data DELETE",
		analytics && !options.turnOffAnalytics && "--turn-off-analytics",
	].filter(Boolean);
	if (flags.length > 0 && !process.stdin.isTTY) {
		refuse(`Nothing was changed. Confirm with ${flags.join(" ")}`);
	}
	if (
		analytics &&
		!options.turnOffAnalytics &&
		(await ask(`Turn ${analytics} analytics off? Type yes to confirm: `)) !==
			"yes"
	) {
		refuse("Not confirmed. Nothing was changed.");
	}
	const confirmation =
		options.deleteStoredRequestData ??
		(await ask(
			"Delete the stored request data of this project for good? Type DELETE to confirm: ",
		));
	if (confirmation !== "DELETE") {
		refuse("Not confirmed. Nothing was changed.");
	}
	return {
		requestLogs: "off" as const,
		deleteStoredRequestData: "DELETE" as const,
		...(analytics && { turnOffAnalytics: true as const }),
	};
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
	const body =
		value === "off"
			? await confirmOff(current, options)
			: { requestLogs: "full" as const };
	const client = await getApiClient();
	const { data, error } = await client.PATCH(
		"/projects/{id}/request-log-setting",
		{ params: { path: { id: projectId } }, body },
	);
	printSetting(
		data ??
			refuse(messageOf(error, "Could not change the request logs setting")),
		options.json,
	);
}

export function createRequestLogsCommand(): Command {
	const command = new Command("request-logs").description(
		"Whether requests are stored or only counted (changes need an organization owner or admin)",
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
			"Store requests in full, or turn request logs off, which deletes the stored request data for good",
		)
		.argument("<projectId>")
		.addArgument(new Argument("<value>").choices(["full", "off"]))
		.option(
			"--delete-stored-request-data <word>",
			"Pass DELETE to confirm turning request logs off without being asked",
		)
		.option(
			"--turn-off-analytics",
			"Also turn web and product analytics off, if they are in use",
		)
		.option("--json", "Output as JSON")
		.action(setRequestLogs);
	command
		.command("restart-cleanup <projectId>")
		.description(
			"Delete the stored request data once more, for example after a restored backup. Request logs must be off",
		)
		.option("--json", "Output as JSON")
		.action(async (projectId: string, options: JsonOption) => {
			const client = await getApiClient();
			const { data, error } = await client.POST(
				"/projects/{id}/request-log-setting/restart-cleanup",
				{ params: { path: { id: projectId } } },
			);
			printSetting(
				data ?? refuse(messageOf(error, "Could not start the deletion")),
				options.json,
			);
		});
	return command;
}
