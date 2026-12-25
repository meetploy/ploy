/* eslint-disable no-console */
import { Command, InvalidArgumentError, Option } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import {
	isNativeBoatPolicyTtl,
	NATIVE_BOAT_POLICY_DEFAULT_TTL_SECONDS,
	NATIVE_BOAT_POLICY_MAX_TTL_SECONDS,
} from "@meetploy/shared";

import { createResourceOwnerCommand } from "./resource-owner.js";

interface PolicyOptions {
	json?: boolean;
}
interface SetOptions extends PolicyOptions {
	image: string;
	capabilityProfile: "isolated" | "minimal-supervisor" | "task-supervisor";
	confirm: string;
}

function requireConfirmation(projectId: string, confirmation: string) {
	if (confirmation !== projectId) {
		throw new Error("--confirm must equal the exact project ID");
	}
}

function parseTtlSeconds(value: string): number {
	const seconds = Number(value);
	if (!/^\d+$/.test(value) || !isNativeBoatPolicyTtl(seconds)) {
		throw new InvalidArgumentError(
			`--ttl-seconds must be an integer from 1 to ${NATIVE_BOAT_POLICY_MAX_TTL_SECONDS}`,
		);
	}
	return seconds;
}

function print(value: unknown, json?: boolean) {
	// Policy metadata contains no registry/provider credentials and is not an isolation attestation.
	console.log(JSON.stringify(value, null, json ? 0 : 2));
}

export function createSandboxPolicyCommand(): Command {
	const command = new Command("sandbox-policy").description(
		"Manage approved project sandbox recipes (organization owners/admins)",
	);
	command
		.command("get <projectId>")
		.option("--json", "Output policy metadata as JSON")
		.action(async (projectId: string, options: PolicyOptions) => {
			const client = await getApiClient();
			const result = await client.GET("/projects/{projectId}/sandbox-policy", {
				params: { path: { projectId } },
			});
			if (result.error || !result.data) {
				throw new ApiClientError(
					"Could not read sandbox policy",
					result.response.status,
				);
			}
			print(result.data, options.json);
		});
	command
		.command("set <projectId>")
		.description(
			"Pin an approved Docker image; existing incompatible sandboxes are never silently replaced",
		)
		.requiredOption(
			"--image <digest>",
			"Immutable registry/image@sha256:... reference",
		)
		.addOption(
			new Option(
				"--capability-profile <profile>",
				"Explicit hardened runtime capability profile",
			)
				.choices(["isolated", "minimal-supervisor", "task-supervisor"])
				.default("isolated"),
		)
		.requiredOption(
			"--confirm <projectId>",
			"Confirm the exact target project ID",
		)
		.option("--json", "Output policy metadata as JSON")
		.action(async (projectId: string, options: SetOptions) => {
			requireConfirmation(projectId, options.confirm);
			const client = await getApiClient();
			const result = await client.PUT("/projects/{projectId}/sandbox-policy", {
				params: { path: { projectId } },
				body: {
					provider: "docker",
					image: options.image,
					capabilityProfile: options.capabilityProfile,
					confirmation: options.confirm,
				},
			});
			if (result.error || !result.data) {
				throw new ApiClientError(
					"Could not set sandbox policy",
					result.response.status,
				);
			}
			print(result.data, options.json);
		});
	command
		.command("set-ttl <projectId>")
		.description(
			"Set the approved TTL of the project's active native Boat recipe; launches may only shorten it",
		)
		.requiredOption(
			"--ttl-seconds <seconds>",
			`Approved machine lifetime in seconds (default ${NATIVE_BOAT_POLICY_DEFAULT_TTL_SECONDS}, at most ${NATIVE_BOAT_POLICY_MAX_TTL_SECONDS})`,
			parseTtlSeconds,
		)
		.requiredOption(
			"--confirm <projectId>",
			"Confirm the exact target project ID",
		)
		.option("--json", "Output policy metadata as JSON")
		.action(
			async (
				projectId: string,
				options: PolicyOptions & { ttlSeconds: number; confirm: string },
			) => {
				requireConfirmation(projectId, options.confirm);
				const client = await getApiClient();
				const result = await client.PUT(
					"/projects/{projectId}/sandbox-policy/execution-limits",
					{
						params: { path: { projectId } },
						body: {
							ttlSeconds: options.ttlSeconds,
							confirmation: options.confirm,
						},
					},
				);
				if (result.error || !result.data) {
					throw new ApiClientError(
						"Could not set approved sandbox TTL",
						result.response.status,
					);
				}
				print(result.data, options.json);
			},
		);
	command
		.command("delete <projectId>")
		.description(
			"Disable the recipe without deleting task files or falling back to stock images",
		)
		.requiredOption(
			"--confirm <projectId>",
			"Confirm the exact target project ID",
		)
		.option("--json", "Output policy metadata as JSON")
		.action(
			async (
				projectId: string,
				options: PolicyOptions & { confirm: string },
			) => {
				requireConfirmation(projectId, options.confirm);
				const client = await getApiClient();
				const result = await client.DELETE(
					"/projects/{projectId}/sandbox-policy",
					{
						params: { path: { projectId } },
						body: { confirmation: "DELETE", projectId },
					},
				);
				if (result.error || !result.data) {
					throw new ApiClientError(
						"Could not disable sandbox policy",
						result.response.status,
					);
				}
				print(result.data, options.json);
			},
		);
	command.addCommand(createResourceOwnerCommand());
	return command;
}
