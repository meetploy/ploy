/* eslint-disable no-console */
import { Command, InvalidArgumentError } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

interface AnalyticsReadOptions {
	start?: string;
	end?: string;
	limit?: number;
	json?: boolean;
}

function analyticsDate(value: string): string {
	if (
		!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
		!Number.isFinite(Date.parse(value))
	) {
		throw new InvalidArgumentError("Use an ISO 8601 timestamp with timezone");
	}
	return new Date(value).toISOString();
}

function analyticsLimit(maximum: number) {
	return (value: string): number => {
		if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > maximum) {
			throw new InvalidArgumentError(`Limit must be between 1 and ${maximum}`);
		}
		return Number(value);
	};
}

export function createAnalyticsCommand(): Command {
	const command = new Command("analytics").description(
		"Read project product analytics; request analytics remain separate",
	);
	for (const resource of ["overview", "events", "export", "config"] as const) {
		const read = command
			.command(`${resource} <projectId>`)
			.option("--json", "Output compact JSON");
		if (resource !== "config") {
			read
				.option(
					"--start <timestamp>",
					"Inclusive event time (retained history only)",
					analyticsDate,
				)
				.option("--end <timestamp>", "Exclusive event time", analyticsDate);
		}
		if (resource === "events" || resource === "export") {
			read.option(
				"--limit <count>",
				"Maximum rows returned; not a full-history delivery guarantee",
				analyticsLimit(resource === "events" ? 100 : 1000),
			);
		}
		read.action(async (projectId: string, options: AnalyticsReadOptions) => {
			const client = await getApiClient();
			const result = await client.GET(
				`/projects/{projectId}/product-analytics/${resource}`,
				{
					params: {
						path: { projectId },
						query: {
							start: options.start,
							end: options.end,
							limit: options.limit,
						},
					},
				},
			);
			const response = result.response;
			if (result.error || !result.data) {
				throw new ApiClientError(
					"Could not read product analytics",
					response.status,
				);
			}
			console.log(JSON.stringify(result.data, null, options.json ? 0 : 2));
			if ("truncated" in result.data && result.data.truncated) {
				console.error(
					"Export truncated. Narrow the time range; this is not a complete export.",
				);
			}
		});
	}
	return command;
}
