/* eslint-disable no-console */
import { Command, InvalidArgumentError, Option } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

interface ScopeOptions {
	org: string;
	json?: boolean;
}
interface DelegateOptions extends ScopeOptions {
	tenant: string;
	task: string;
	models: string[];
	deployment?: string;
	ttlSeconds: number;
	maxRequests?: number;
	rateRequests?: number;
	rateWindowSeconds?: number;
}

function positiveInteger(value: string): number {
	if (
		!/^[1-9]\d*$/.test(value) ||
		!Number.isSafeInteger(Number(value)) ||
		Number(value) > 2_147_483_647
	) {
		throw new InvalidArgumentError(
			"Expected a positive integer no larger than 2147483647.",
		);
	}
	return Number(value);
}
function boundedSeconds(value: string): number {
	const number = positiveInteger(value);
	if (number > 600) {
		throw new InvalidArgumentError("Expected 1..600 seconds.");
	}
	return number;
}
function dataOrThrow<T>(result: {
	data?: T;
	error?: unknown;
	response: Response;
}): T {
	if (result.error || result.data === undefined) {
		const message =
			result.error &&
			typeof result.error === "object" &&
			"message" in result.error &&
			typeof result.error.message === "string"
				? result.error.message
				: "AI management request failed";
		throw new ApiClientError(message, result.response.status);
	}
	return result.data;
}
async function run(action: () => Promise<void>): Promise<void> {
	try {
		await action();
	} catch (error) {
		console.error(
			error instanceof ApiClientError
				? `Error: ${error.message} (${String(error.status)})`
				: error instanceof Error
					? `Error: ${error.message}`
					: "Error: AI management request failed",
		);
		process.exitCode = 1;
	}
}

export function createAiCommand(): Command {
	const ai = new Command("ai").description(
		"Manage own-project AI and short-lived task credentials (owner/admin only)",
	);
	ai.command("delegate <projectId>")
		.requiredOption("--org <id>", "Exact owning organization ID")
		.requiredOption("--tenant <id>", "Authorized tenant ID")
		.requiredOption("--task <id>", "Authorized task ID")
		.requiredOption("--models <model...>", "Exact allowed upstream model IDs")
		.option("--deployment <id>", "Optional deployment in the same project")
		.option(
			"--ttl-seconds <seconds>",
			"Lifetime, capped by the logged-in session",
			boundedSeconds,
			600,
		)
		.option(
			"--max-requests <count>",
			"Total admitted upstream attempts",
			positiveInteger,
		)
		.option(
			"--rate-requests <count>",
			"Requests per fixed window (requires --rate-window-seconds)",
			positiveInteger,
		)
		.option(
			"--rate-window-seconds <seconds>",
			"Fixed window 1..600 seconds (requires --rate-requests)",
			boundedSeconds,
		)
		.option(
			"--json",
			"Output the sensitive short-lived task token as JSON; protect stdout",
		)
		.action(async (projectId: string, options: DelegateOptions) => {
			await run(async () => {
				if (
					(options.rateRequests === undefined) !==
					(options.rateWindowSeconds === undefined)
				) {
					throw new Error(
						"--rate-requests and --rate-window-seconds must be provided together",
					);
				}
				const client = await getApiClient();
				const result = dataOrThrow(
					await client.POST(
						"/orgs/{orgId}/projects/{projectId}/ai/delegations",
						{
							params: { path: { orgId: options.org, projectId } },
							body: {
								deploymentId: options.deployment,
								tenantId: options.tenant,
								taskId: options.task,
								models: options.models,
								ttlSeconds: options.ttlSeconds,
								maxRequests: options.maxRequests,
								rate:
									options.rateRequests === undefined
										? undefined
										: {
												requests: options.rateRequests,
												windowSeconds: options.rateWindowSeconds!,
											},
							},
						},
					),
				);
				if (options.json) {
					console.log(JSON.stringify(result));
				} else {
					console.log(
						`AI grant: ${result.grantId}\nExpires: ${new Date(result.expiresAt).toISOString()}\nToken hidden. Use --json only with protected stdout to receive the task credential.`,
					);
				}
			});
		});
	ai.command("revoke <projectId> <grantId>")
		.requiredOption("--org <id>", "Exact owning organization ID")
		.option("--yes", "Confirm revoking future admissions for this grant")
		.option("--json", "Output confirmation as JSON")
		.action(
			async (
				projectId: string,
				grantId: string,
				options: ScopeOptions & { yes?: boolean },
			) => {
				await run(async () => {
					if (!options.yes) {
						throw new Error(
							"Revocation requires --yes; accepted in-flight inference is not terminated",
						);
					}
					const client = await getApiClient();
					const result = dataOrThrow(
						await client.POST(
							"/orgs/{orgId}/projects/{projectId}/ai/delegations/{grantId}/revoke",
							{
								params: { path: { orgId: options.org, projectId, grantId } },
								body: { confirmation: "REVOKE" },
							},
						),
					);
					console.log(
						options.json
							? JSON.stringify(result)
							: `AI grant revoked: ${grantId}`,
					);
				});
			},
		);
	ai.command("configure <projectId>")
		.requiredOption("--org <id>", "Exact owning organization ID")
		.addOption(
			new Option(
				"--enabled <value>",
				"Enable or disable project AI; never changes billing",
			)
				.choices(["true", "false"])
				.makeOptionMandatory(),
		)
		.option("--json", "Output configuration as JSON")
		.action(
			async (
				projectId: string,
				options: ScopeOptions & { enabled: "true" | "false" },
			) => {
				await run(async () => {
					const client = await getApiClient();
					const result = dataOrThrow(
						await client.PATCH(
							"/orgs/{orgId}/projects/{projectId}/ai/configuration",
							{
								params: { path: { orgId: options.org, projectId } },
								body: { enabled: options.enabled === "true" },
							},
						),
					);
					console.log(
						options.json
							? JSON.stringify(result)
							: `Project AI ${result.enabled ? "enabled" : "disabled"}: ${result.projectId}`,
					);
				});
			},
		);
	ai.command("models <projectId>")
		.requiredOption("--org <id>", "Exact owning organization ID")
		.option("--json", "Output actual upstream catalog as JSON (no inference)")
		.action(async (projectId: string, options: ScopeOptions) => {
			await run(async () => {
				const client = await getApiClient();
				const result = dataOrThrow(
					await client.GET("/orgs/{orgId}/projects/{projectId}/ai/models", {
						params: { path: { orgId: options.org, projectId } },
					}),
				);
				console.log(JSON.stringify(result, null, options.json ? undefined : 2));
			});
		});
	return ai;
}
