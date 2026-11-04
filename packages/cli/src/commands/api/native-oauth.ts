/* eslint-disable no-console */
import { Command, Option } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

interface NativeOptions {
	org: string;
	json?: boolean;
	name?: string;
	redirectUri?: string[];
	scope?: string[];
	publicLogin?: "true" | "false";
	confirm?: string;
	confirmation?: "DELETE";
}
type Operation = "list" | "get" | "create" | "update" | "delete" | "revoke";
const root = "/orgs/{orgId}/oauth/native/clients";
const item = "/orgs/{orgId}/oauth/native/clients/{clientId}";

function unwrap(result: {
	data?: unknown;
	error?: unknown;
	response: Response;
}): unknown {
	if (result.error || result.data === undefined) {
		const message =
			typeof result.error === "object" &&
			result.error &&
			"message" in result.error
				? String(result.error.message)
				: "Native OAuth request failed";
		throw new ApiClientError(message, result.response.status);
	}
	return result.data;
}

export async function runNativeOAuth(
	operation: Operation,
	options: NativeOptions,
	clientId?: string,
): Promise<void> {
	try {
		if (
			["update", "delete", "revoke"].includes(operation) &&
			(!clientId || options.confirm !== clientId)
		) {
			throw new ApiClientError(
				"--confirm must exactly match the client ID",
				400,
			);
		}
		if (operation === "delete" && options.confirmation !== "DELETE") {
			throw new ApiClientError("Deletion requires --confirmation DELETE", 400);
		}
		if (
			operation === "update" &&
			!options.redirectUri &&
			!options.scope &&
			options.publicLogin === undefined
		) {
			throw new ApiClientError(
				"Update requires --redirect-uri, --scope or --public-login",
				400,
			);
		}
		const client = await getApiClient();
		const orgParams = { path: { orgId: options.org } };
		const clientParams = {
			path: { orgId: options.org, clientId: clientId || "" },
		};
		let data: unknown;
		switch (operation) {
			case "list":
				data = unwrap(await client.GET(root, { params: orgParams }));
				break;
			case "get":
				data = unwrap(await client.GET(item, { params: clientParams }));
				break;
			case "create":
				if (
					!options.name ||
					!options.redirectUri?.length ||
					!options.scope?.length
				) {
					throw new ApiClientError(
						"Create requires --name, --redirect-uri and --scope",
						400,
					);
				}
				data = unwrap(
					await client.POST(root, {
						params: orgParams,
						body: {
							name: options.name,
							redirectUris: options.redirectUri,
							scopes: options.scope,
						},
					}),
				);
				break;
			case "update":
				data = unwrap(
					await client.PATCH(item, {
						params: clientParams,
						body: {
							confirm: options.confirm!,
							...(options.redirectUri
								? { redirectUris: options.redirectUri }
								: {}),
							...(options.scope ? { scopes: options.scope } : {}),
							...(options.publicLogin !== undefined
								? { allowPublicLogin: options.publicLogin === "true" }
								: {}),
						},
					}),
				);
				break;
			case "delete":
				data = unwrap(
					await client.DELETE(item, {
						params: clientParams,
						body: { confirm: options.confirm!, confirmation: "DELETE" },
					}),
				);
				break;
			case "revoke":
				data = unwrap(
					await client.POST(
						"/orgs/{orgId}/oauth/native/clients/{clientId}/revoke",
						{ params: clientParams, body: { confirm: options.confirm! } },
					),
				);
				break;
		}
		if (!options.json) {
			console.log(
				operation === "create"
					? "Native client created. Use the exact returned clientId as the app audience. Public login is disabled until explicitly enabled; registry clients always require browser consent."
					: "Native OAuth registry result:",
			);
		}
		console.log(JSON.stringify(data, null, 2));
	} catch (error) {
		if (!(error instanceof ApiClientError)) {
			throw error;
		}
		console.error(`Error: ${error.message}`);
		process.exitCode = 1;
	}
}

export function createNativeOauthCommand(): Command {
	const oauth = new Command("native-oauth").description(
		"Manage organization-owned public PKCE identity clients (owner/admin only)",
	);
	const client = new Command("client").description(
		"Registered client IDs are immutable and globally unique; env registrations are operator-only",
	);
	const base = (name: string, description: string) =>
		client
			.command(name)
			.description(description)
			.requiredOption("--org <id>", "Owning organization ID")
			.option("--json", "Output JSON only");
	base("list", "List your organization's active registry clients").action(
		async (options: NativeOptions) => {
			await runNativeOAuth("list", options);
		},
	);
	base("get <clientId>", "Read a registered client").action(
		async (id: string, options: NativeOptions) => {
			await runNativeOAuth("get", options, id);
		},
	);
	base(
		"create",
		"Create a private, organization-scoped client; does not alter local or production settings",
	)
		.requiredOption("--name <slug>", "Lowercase slug, max64 characters")
		.requiredOption(
			"--redirect-uri <uris...>",
			"Registered HTTPS URI or loopback URI without port",
		)
		.requiredOption("--scope <scopes...>", "Allowed scopes including openid")
		.action(async (options: NativeOptions) => {
			await runNativeOAuth("create", options);
		});
	base(
		"update <clientId>",
		"Replace policy and revoke all previous codes, consent and grants",
	)
		.requiredOption("--confirm <clientId>", "Confirm exact client ID")
		.option("--redirect-uri <uris...>", "Replace registered redirects")
		.option("--scope <scopes...>", "Replace allowed scopes")
		.addOption(
			new Option(
				"--public-login <boolean>",
				"Allow non-members with explicit browser consent",
			).choices(["true", "false"]),
		)
		.action(async (id: string, options: NativeOptions) => {
			await runNativeOAuth("update", options, id);
		});
	base(
		"revoke <clientId>",
		"Revoke all codes, consent and grants; keep client for future sign-in",
	)
		.requiredOption("--confirm <clientId>", "Confirm exact client ID")
		.action(async (id: string, options: NativeOptions) => {
			await runNativeOAuth("revoke", options, id);
		});
	base(
		"delete <clientId>",
		"Permanently retire the client ID and revoke all access",
	)
		.requiredOption("--confirm <clientId>", "Confirm exact client ID")
		.addOption(
			new Option("--confirmation <text>", "Type DELETE")
				.choices(["DELETE"])
				.makeOptionMandatory(),
		)
		.action(async (id: string, options: NativeOptions) => {
			await runNativeOAuth("delete", options, id);
		});
	return oauth.addCommand(client);
}
