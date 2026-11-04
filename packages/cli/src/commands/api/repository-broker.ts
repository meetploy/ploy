import { Option } from "commander";

import { getApiUrl, getAuthToken } from "@/lib/config.js";

import type { Command } from "commander";

export interface BrokerCLIOptions {
	org?: string;
	project?: string;
	nativeClient?: string;
	broker?: string;
	tenant?: string;
	permission?: string[];
	ttl?: number;
	consentId?: string;
	grant?: string;
	enabled?: string;
	publishEnabled?: string;
	confirm?: string;
	confirmation?: string;
	serviceSecretStdin?: boolean;
	nativeTokenStdin?: boolean;
	json?: boolean;
}
export interface BrokerCLIDeps {
	stdin: () => Promise<string>;
	platformToken: () => Promise<string | undefined>;
	apiUrl: () => Promise<string>;
	request: typeof fetch;
	output: (value: string) => void;
}
async function stdinSecret(): Promise<string> {
	if (process.stdin.isTTY) {
		throw new Error(
			"Pipe the credential on stdin; interactive or argv credentials are not supported",
		);
	}
	let value = "";
	for await (const chunk of process.stdin) {
		value += String(chunk);
		if (value.length > 8192) {
			throw new Error("Credential input too large");
		}
	}
	return value.trim();
}
const defaults: BrokerCLIDeps = {
	stdin: stdinSecret,
	platformToken: async () => (await getAuthToken()) || undefined,
	apiUrl: getApiUrl,
	request: fetch,
	output: (value) => {
		process.stdout.write(`${value}\n`);
	},
};
function required(value: string | undefined, label: string) {
	if (!value || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
		throw new Error(`${label} is required and must be a valid ID`);
	}
	return value;
}
export async function runRepositoryBroker(
	operation: "configure" | "get" | "request" | "list" | "status" | "revoke",
	options: BrokerCLIOptions,
	deps: BrokerCLIDeps = defaults,
): Promise<void> {
	const origin = new URL(await deps.apiUrl());
	if (
		origin.username ||
		origin.password ||
		origin.search ||
		origin.hash ||
		(origin.protocol !== "https:" &&
			!["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname))
	) {
		throw new Error(
			"Broker API must use HTTPS (localhost is allowed for development)",
		);
	}
	let method = "GET";
	let path: string;
	let body: Record<string, unknown> | undefined;
	let token: string | undefined;
	if (operation === "configure" || operation === "get") {
		const org = required(options.org, "--org");
		const project = required(options.project, "--project");
		path = `/orgs/${org}/projects/${project}/repository-broker`;
		token = await deps.platformToken();
		if (operation === "configure") {
			if (!options.serviceSecretStdin || options.confirm !== project) {
				throw new Error(
					"Configure requires --service-secret-stdin and --confirm matching the project ID",
				);
			}
			if (
				!["true", "false"].includes(options.enabled || "") ||
				!["true", "false"].includes(options.publishEnabled || "")
			) {
				throw new Error(
					"Explicit --enabled and --publish-enabled true|false are required",
				);
			}
			const secret = await deps.stdin();
			if (!/^[A-Za-z0-9_-]{43,256}$/.test(secret)) {
				throw new Error(
					"Service credential must be 32+ random bytes encoded as base64url on stdin",
				);
			}
			method = "PUT";
			body = {
				nativeClientId: required(options.nativeClient, "--native-client"),
				serviceSecret: secret,
				enabled: options.enabled === "true",
				publishEnabled: options.publishEnabled === "true",
				confirmation: "CONFIGURE",
			};
		}
	} else {
		const broker = required(options.broker, "--broker");
		if (!options.nativeTokenStdin) {
			throw new Error(
				"Owner access operations require --native-token-stdin; platform credentials are never substituted",
			);
		}
		token = await deps.stdin();
		if (!token || token.length > 8192 || /[\r\n]/.test(token)) {
			throw new Error("Invalid native credential input");
		}
		const base = `/repository-broker/${broker}`;
		if (operation === "request") {
			const permissions = options.permission || ["read"];
			if (
				!permissions.length ||
				permissions.some((p) => !["read", "publish"].includes(p))
			) {
				throw new Error("Permissions must be read and/or publish");
			}
			const ttlSeconds = options.ttl ?? 86400;
			if (
				!Number.isInteger(ttlSeconds) ||
				ttlSeconds < 60 ||
				ttlSeconds > 2592000
			) {
				throw new Error("--ttl must be 60..2592000 seconds");
			}
			method = "POST";
			path = `${base}/consents`;
			body = {
				tenantId: required(options.tenant, "--tenant"),
				permissions,
				ttlSeconds,
			};
		} else if (operation === "list") {
			path = `${base}/repositories?tenantId=${required(options.tenant, "--tenant")}`;
		} else if (operation === "status") {
			path = `${base}/consents/${required(options.consentId, "--consent-id")}`;
		} else {
			const grant = required(options.grant, "--grant");
			if (options.confirm !== grant || options.confirmation !== "REVOKE") {
				throw new Error(
					"Revocation requires --confirm matching the grant and --confirmation REVOKE",
				);
			}
			method = "POST";
			path = `${base}/grants/${grant}/revoke`;
			body = { confirmation: "REVOKE" };
		}
	}
	if (!token) {
		throw new Error("Ploy login required");
	}
	let response: Response;
	try {
		response = await deps.request(new URL(path, origin), {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: body ? JSON.stringify(body) : undefined,
			redirect: "error",
			signal: AbortSignal.timeout(30000),
		});
	} catch {
		throw new Error("Broker request failed; credentials were not printed");
	}
	if (!response.ok) {
		throw new Error(`Repository broker request rejected (${response.status})`);
	}
	let value: unknown;
	try {
		value = await response.json();
	} catch {
		throw new Error("Invalid repository broker response");
	}
	if (typeof value !== "object" || !value) {
		throw new Error("Invalid repository broker response");
	}
	const forbidden = /token|secret|credential|authorizationheader/i;
	const secrets = [
		token,
		typeof body?.serviceSecret === "string" ? body.serviceSecret : "",
	].filter(Boolean);
	const safe = (v: unknown): unknown => {
		if (typeof v === "string") {
			for (const secret of secrets) {
				v = (v as string).replaceAll(secret, "[REDACTED]");
			}
			return v;
		}
		if (Array.isArray(v)) {
			return v.map(safe);
		}
		if (v && typeof v === "object") {
			return Object.fromEntries(
				Object.entries(v)
					.filter(([key]) => !forbidden.test(key))
					.map(([key, val]) => [key, safe(val)]),
			);
		}
		return v;
	};
	deps.output(JSON.stringify(safe(value), null, 2));
}
export function registerRepositoryBrokerCommands(parent: Command) {
	const broker = parent
		.command("repository-broker")
		.description(
			"Manage project-bound selected-repository source and publishing consent",
		);
	const handle =
		(operation: Parameters<typeof runRepositoryBroker>[0]) =>
		async (options: BrokerCLIOptions) => {
			try {
				await runRepositoryBroker(operation, options);
			} catch (error) {
				process.stderr.write(
					`${error instanceof Error ? error.message : "Repository broker request failed"}\n`,
				);
				process.exitCode = 1;
			}
		};
	const project = (c: Command) =>
		c
			.requiredOption("--org <id>", "Service organization ID")
			.requiredOption("--project <id>", "Service project ID")
			.option("--json", "JSON output");
	project(
		broker
			.command("get")
			.description("Read configuration; never returns credentials"),
	).action(handle("get"));
	project(
		broker
			.command("configure")
			.description(
				"Configure or rotate root-service access; invalidates previous grants and task connections",
			),
	)
		.requiredOption(
			"--native-client <id>",
			"Approved native client ID in the service organization",
		)
		.requiredOption(
			"--service-secret-stdin",
			"Read service credential from stdin; store it only in trusted service secrets",
		)
		.addOption(
			new Option("--enabled <boolean>", "Explicit source access flag")
				.choices(["true", "false"])
				.makeOptionMandatory(),
		)
		.addOption(
			new Option("--publish-enabled <boolean>", "Explicit publication flag")
				.choices(["true", "false"])
				.makeOptionMandatory(),
		)
		.requiredOption("--confirm <project-id>", "Confirm exact project ID")
		.action(handle("configure"));
	const access = broker
		.command("access")
		.description(
			"Owner-native selected-repository browser consent; no platform-token fallback",
		);
	const native = (c: Command) =>
		c
			.requiredOption("--broker <id>", "Service broker ID")
			.requiredOption(
				"--native-token-stdin",
				"Read owner native access token from stdin",
			)
			.option("--json", "JSON output");
	native(
		access
			.command("request")
			.description(
				"Create a browser consent request; does not itself grant repository access",
			),
	)
		.requiredOption(
			"--tenant <id>",
			"Service tenant context (not identity authority)",
		)
		.option("--permission <permission...>", "read and/or publish")
		.option("--ttl <seconds>", "Consent duration, 60..2592000 seconds", Number)
		.action(handle("request"));
	native(access.command("list"))
		.requiredOption("--tenant <id>", "Service tenant context")
		.action(handle("list"));
	native(access.command("status"))
		.requiredOption("--consent-id <id>", "Browser consent ID")
		.action(handle("status"));
	native(access.command("revoke"))
		.requiredOption("--grant <id>", "Owner repository authorization ID")
		.requiredOption("--confirm <id>", "Confirm exact authorization ID")
		.requiredOption("--confirmation <word>", "REVOKE")
		.action(handle("revoke"));
}
