/* eslint-disable no-console */
import { Command } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

export type PrivateProfileAction =
	| "provision"
	| "metadata"
	| "lease"
	| "lease-launch"
	| "lease-stop"
	| "lease-metadata"
	| "revoke"
	| "capabilities"
	| "proof"
	| "proof-metadata";
export interface PrivateProfileOptions {
	org: string;
	stdin?: boolean;
	confirm?: string;
	sandboxConfirm?: string;
	owner?: string;
	version?: string;
	json?: boolean;
}
interface Result {
	data?: unknown;
	error?: unknown;
	response: Response;
}
type Request = (
	path: string,
	options: {
		params: { path: Record<string, string>; query?: Record<string, string> };
		body?: unknown;
	},
) => Promise<Result>;
const safeId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const fields = [
	"profileId",
	"organizationId",
	"projectId",
	"ownerId",
	"ownerIssuer",
	"ownerSubject",
	"tenantId",
	"connectionId",
	"family",
	"provider",
	"providerIssuer",
	"providerAccountHash",
	"version",
	"generation",
	"expiresAt",
	"createdAt",
	"revokedAt",
	"leaseId",
	"leaseEpoch",
	"taskId",
	"attemptId",
	"epoch",
	"sandboxId",
	"scopeHash",
	"hardNotAfter",
	"status",
	"protectionKind",
	"stopped",
	"descendantsStopped",
	"profileRemoved",
	"fenceInstalled",
	"mountDetached",
	"available",
	"reason",
	"sourceHash",
	"proofId",
	"phase",
];
function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
export function privateProfileOutput(value: unknown): Record<string, unknown> {
	const item = record(value);
	const result: Record<string, unknown> = {};
	for (const key of fields) {
		const value = item[key];
		if (
			value === null ||
			["string", "number", "boolean"].includes(typeof value)
		) {
			result[key] = value;
		}
	}
	if (Array.isArray(item.files)) {
		result.files = item.files.map((file) => {
			const f = record(file);
			return { name: typeof f.name === "string" ? f.name : "", readonly: true };
		});
	}
	if (item.stopReceipt) {
		result.stopReceipt = privateProfileOutput(item.stopReceipt);
	}
	if (Array.isArray(item.receipts)) {
		result.receipts = item.receipts.map(privateProfileOutput);
	}
	if (item.protection) {
		const p = record(item.protection);
		const allowed = [
			"sourceKind",
			"agentUid",
			"agentGid",
			"clearedGroups",
			"noNewPrivs",
			"effectiveCapabilitiesEmpty",
			"writableStateSeparated",
			"agentReadAllowed",
			"agentWriteDenied",
			"agentUnlinkDenied",
			"agentRenameDenied",
			"agentChmodDenied",
			"fileUid",
			"fileGid",
			"fileMode",
			"fileLinks",
			"fileSymlink",
			"parentUid",
			"parentGid",
			"parentMode",
			"ancestorsRootProtected",
			"kernelReadonly",
		];
		result.protection = Object.fromEntries(
			allowed
				.filter(
					(key) =>
						key in p && ["string", "number", "boolean"].includes(typeof p[key]),
				)
				.map((key) => [key, p[key]]),
		);
	}
	return result;
}
export async function readPrivateProfileStdin(
	input: AsyncIterable<string | Uint8Array> = process.stdin,
): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of input) {
		const b = Buffer.from(chunk);
		bytes += b.length;
		if (bytes > 100000) {
			throw new ApiClientError("PROFILE_INVALID", 413);
		}
		chunks.push(b);
	}
	let value: unknown;
	try {
		value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new ApiClientError("PROFILE_INVALID", 400);
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new ApiClientError("PROFILE_INVALID", 400);
	}
	return value as Record<string, unknown>;
}
export async function runPrivateProfile(
	action: PrivateProfileAction,
	projectId: string,
	resourceId: string | undefined,
	options: PrivateProfileOptions,
	stdin: () => Promise<Record<string, unknown>> = readPrivateProfileStdin,
) {
	for (const value of [
		projectId,
		options.org,
		...(resourceId ? [resourceId] : []),
	]) {
		if (!safeId.test(value)) {
			throw new ApiClientError("PROFILE_INVALID", 400);
		}
	}
	const params = {
		path: {
			projectId,
			profileId: resourceId ?? "",
			leaseId: resourceId ?? "",
			connectionId: resourceId ?? "",
			proofId: resourceId ?? "",
		},
		query: { organizationId: options.org },
	};
	let endpoint = "/projects/{projectId}/private-profiles";
	let method: "GET" | "POST" = "POST";
	let body: Record<string, unknown> = { organizationId: options.org };
	if (action === "provision" || action === "lease") {
		if (!options.stdin) {
			throw new ApiClientError(
				"Private profile provision/lease requires --stdin; secret bytes are never CLI arguments",
				400,
			);
		}
		const input = await stdin();
		if (
			input.organizationId !== undefined &&
			input.organizationId !== options.org
		) {
			throw new ApiClientError("PROFILE_INVALID", 400);
		}
		body = { ...input, organizationId: options.org };
		if (action === "lease") {
			endpoint += "/{profileId}/leases";
		}
	} else if (action === "capabilities") {
		endpoint = "/projects/{projectId}/private-profile-capabilities";
		method = "GET";
	} else if (action === "proof-metadata") {
		endpoint = "/projects/{projectId}/private-profile-proofs/{proofId}";
		method = "GET";
	} else if (action === "proof") {
		if (options.confirm !== projectId) {
			throw new ApiClientError("Explicit project confirmation required", 400);
		}
		endpoint = "/projects/{projectId}/private-profile-proofs/{proofId}/advance";
		body = { ...body, confirmation: projectId };
	} else if (action === "metadata") {
		endpoint += "/{profileId}";
		method = "GET";
	} else if (action === "lease-metadata") {
		endpoint = "/projects/{projectId}/execution-leases/{leaseId}";
		method = "GET";
	} else if (action === "lease-launch" || action === "lease-stop") {
		if (options.confirm !== projectId || !options.sandboxConfirm) {
			throw new ApiClientError(
				"Explicit project and sandbox confirmations required",
				400,
			);
		}
		endpoint = `/projects/{projectId}/execution-leases/{leaseId}/${action === "lease-stop" ? "stop" : "launch"}`;
		body = {
			...body,
			confirmation: projectId,
			sandboxConfirmation: options.sandboxConfirm,
		};
	} else {
		const version = Number(options.version);
		if (
			options.confirm !== projectId ||
			!options.owner ||
			!safeId.test(options.owner) ||
			!Number.isSafeInteger(version) ||
			version < 1
		) {
			throw new ApiClientError(
				"Explicit project, owner and version revocation scope required",
				400,
			);
		}
		endpoint =
			"/projects/{projectId}/private-profile-connections/{connectionId}/revoke";
		body = {
			...body,
			ownerId: options.owner,
			version,
			confirmation: projectId,
		};
	}
	const client = await getApiClient();
	const request = client[method] as unknown as Request;
	const response = await request(endpoint, {
		params,
		...(method === "POST" ? { body } : {}),
	});
	if (!response.response.ok || response.error || !response.data) {
		const code = record(response.error).code;
		const known = [
			"PROFILE_INVALID",
			"PROFILE_EXPIRED",
			"PROFILE_REVOKED",
			"PROFILE_NOT_FOUND",
			"LEASE_INVALID",
			"LEASE_EXPIRED",
			"LEASE_REVOKED",
			"LEASE_NOT_FOUND",
			"CONNECTION_BUSY",
			"PROTECTION_UNAVAILABLE",
			"ROOT_EXEC_UNCONFIRMED",
			"REVOCATION_INCOMPLETE",
		];
		throw new ApiClientError(
			typeof code === "string" && known.includes(code)
				? code
				: "PRIVATE_PROFILE_REQUEST_FAILED",
			response.response.status,
		);
	}
	return privateProfileOutput(response.data);
}
export function createPrivateProfileCommand(): Command {
	const root = new Command("private-profile").description(
		"Private protected-file profiles and absolute execution leases; secret bytes only on stdin",
	);
	for (const action of [
		"provision",
		"metadata",
		"lease",
		"lease-launch",
		"lease-stop",
		"lease-metadata",
		"revoke",
		"capabilities",
		"proof",
		"proof-metadata",
	] as const) {
		const command = root
			.command(
				action +
					(action === "provision" || action === "capabilities"
						? " <projectId>"
						: " <projectId> <resourceId>"),
			)
			.requiredOption("--org <id>", "Pinned owning organization")
			.option("--json", "Metadata-only JSON");
		if (action === "provision" || action === "lease") {
			command.requiredOption(
				"--stdin",
				"Read private JSON from stdin, never process arguments",
			);
		}
		if (
			action === "lease-launch" ||
			action === "lease-stop" ||
			action === "revoke" ||
			action === "proof"
		) {
			command.requiredOption("--confirm <projectId>", "Confirm exact project");
		}
		if (action === "lease-launch" || action === "lease-stop") {
			command.requiredOption(
				"--sandbox-confirm <sandboxId>",
				"Confirm exact external sandbox",
			);
		}
		if (action === "revoke") {
			command
				.requiredOption("--owner <id>", "Pinned application owner")
				.requiredOption(
					"--version <number>",
					"Fence this and every earlier connection version",
				);
		}
		command.action(
			async (
				projectId: string,
				resourceOrOptions: string | PrivateProfileOptions,
				maybeOptions?: PrivateProfileOptions,
			) => {
				const resource =
					typeof resourceOrOptions === "string" ? resourceOrOptions : undefined;
				const options =
					typeof resourceOrOptions === "string"
						? maybeOptions!
						: resourceOrOptions;
				try {
					console.log(
						JSON.stringify(
							await runPrivateProfile(action, projectId, resource, options),
							null,
							2,
						),
					);
				} catch (error) {
					console.error(
						error instanceof ApiClientError
							? error.message
							: "PRIVATE_PROFILE_REQUEST_FAILED",
					);
					process.exitCode = 1;
				}
			},
		);
	}
	return root;
}
