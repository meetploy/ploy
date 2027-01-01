/* eslint-disable no-console */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { Command } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

interface RecipeOptions {
	org: string;
	confirm?: string;
	cleanupConfirmation?: "DELETE";
	setup?: string;
	sourceDigest?: string;
	artifact?: string[];
	runtimeBundle?: string;
	cliVersions?: string;
	idempotencyKey?: string;
	wait?: boolean;
	json?: boolean;
	expectedRevision?: string;
}
interface RecipeResult {
	operation: {
		id: string;
		phase: string;
		errorCode: string | null;
		[key: string]: unknown;
	};
}
interface Result {
	data?: RecipeResult;
	error?: unknown;
	response: Response;
}
type RecipeRequest = (
	path: string,
	options: {
		params: { path: Record<string, string>; query?: Record<string, string> };
		body?: unknown;
	},
) => Promise<Result>;

function digest(bytes: Buffer) {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export async function readRecipeInputs(options: RecipeOptions) {
	if (
		!options.setup ||
		!options.sourceDigest ||
		!options.artifact?.length ||
		!options.runtimeBundle ||
		!options.cliVersions ||
		!options.idempotencyKey
	) {
		throw new ApiClientError(
			"Prepare requires approved setup SHA-256, artifacts, runtime bundle name, CLI version manifest and stable idempotency key",
			400,
		);
	}
	const bytes = await readFile(options.setup);
	if (bytes.length > 32768 || digest(bytes) !== options.sourceDigest) {
		throw new ApiClientError(
			"Approved setup SHA-256 does not match the exact local bytes",
			400,
		);
	}
	const artifacts = await Promise.all(
		options.artifact.map(async (entry) => {
			const separator = entry.indexOf("=");
			const name = entry.slice(0, separator);
			if (separator <= 0 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(name)) {
				throw new ApiClientError(
					"Artifacts must be safe-name=local-file; names cannot contain paths",
					400,
				);
			}
			const content = await readFile(entry.slice(separator + 1));
			if (content.length > 2 * 1024 * 1024) {
				throw new ApiClientError(
					"Each recipe artifact is limited to 2 MiB",
					400,
				);
			}
			return {
				name,
				sha256: digest(content),
				contentBase64: content.toString("base64"),
			};
		}),
	);
	const runtime = artifacts.find(
		(artifact) => artifact.name === options.runtimeBundle,
	);
	if (
		!runtime ||
		artifacts.length > 4 ||
		new Set(artifacts.map((artifact) => artifact.name)).size !==
			artifacts.length ||
		artifacts.reduce(
			(total, artifact) =>
				total + Buffer.byteLength(artifact.contentBase64, "base64"),
			0,
		) >
			4 * 1024 * 1024
	) {
		throw new ApiClientError(
			"Exactly one named runtime bundle and at most 4 unique artifacts / 4 MiB total are required",
			400,
		);
	}
	const cliVersions: unknown = JSON.parse(
		await readFile(options.cliVersions, "utf8"),
	);
	if (
		!cliVersions ||
		typeof cliVersions !== "object" ||
		Array.isArray(cliVersions) ||
		Object.values(cliVersions).some((version) => typeof version !== "string")
	) {
		throw new ApiClientError(
			"CLI manifest must be a JSON object of pinned version strings",
			400,
		);
	}
	return {
		sourceKind: "boat-setup" as const,
		setupScript: bytes.toString("utf8"),
		sourceDigest: options.sourceDigest,
		runtimeBundleDigest: runtime.sha256,
		cliVersions,
		artifacts,
		idempotencyKey: options.idempotencyKey,
	};
}

function unwrap(result: Result): RecipeResult {
	if (!result.response.ok || result.error || !result.data?.operation) {
		throw new ApiClientError(
			"Scoped native recipe request failed; inspect operation status before retrying with the same idempotency key",
			result.response.status,
		);
	}
	return result.data;
}

export async function runSandboxRecipe(
	action: "prepare" | "status" | "advance" | "cleanup" | "activate",
	projectId: string,
	options: RecipeOptions,
	operationId?: string,
) {
	if (action !== "status" && options.confirm !== projectId) {
		throw new ApiClientError(
			"--confirm must exactly match the project ID",
			400,
		);
	}
	if (action === "cleanup" && options.cleanupConfirmation !== "DELETE") {
		throw new ApiClientError(
			"Cleanup requires --cleanup-confirmation DELETE; the named snapshot is retained",
			400,
		);
	}
	const { expectedRevision } = options;
	if (
		expectedRevision !== undefined &&
		(action !== "activate" || !/^[1-9][0-9]{0,14}$/.test(expectedRevision))
	) {
		throw new ApiClientError(
			"--expected-revision is a positive integer and only for activate",
			400,
		);
	}
	const client = await getApiClient();
	const params = {
		path: { projectId, operationId: operationId ?? "" },
		query: { organizationId: options.org },
	};
	const post = client.POST as unknown as RecipeRequest;
	const get = client.GET as unknown as RecipeRequest;
	const owner = {
		organizationId: options.org,
		confirmation: projectId,
		...(action === "cleanup" ? { cleanupConfirmation: "DELETE" } : {}),
	};
	if (action === "prepare") {
		const input = await readRecipeInputs(options);
		return unwrap(
			await post("/projects/{projectId}/sandbox-recipes", {
				params,
				body: { ...input, ...owner },
			}),
		);
	}
	if (!operationId) {
		throw new ApiClientError("Recipe operation ID required", 400);
	}
	if (action === "status") {
		return unwrap(
			await get("/projects/{projectId}/sandbox-recipes/{operationId}", {
				params,
			}),
		);
	}
	if (action === "activate") {
		const result = await post(
			"/projects/{projectId}/sandbox-recipes/{operationId}/activate",
			{
				params,
				body: {
					...owner,
					...(expectedRevision === undefined
						? {}
						: { expectedRevision: Number(expectedRevision) }),
				},
			},
		);
		const { message } = (result.error ?? {}) as { message?: unknown };
		if (
			expectedRevision !== undefined &&
			!result.response.ok &&
			typeof message === "string"
		) {
			throw new ApiClientError(message, result.response.status);
		}
		return unwrap(result);
	}
	const deadline = Date.now() + 10 * 60_000;
	for (;;) {
		const result = unwrap(
			await post(
				action === "cleanup"
					? "/projects/{projectId}/sandbox-recipes/{operationId}/cleanup"
					: "/projects/{projectId}/sandbox-recipes/{operationId}/advance",
				{ params, body: owner },
			),
		);
		if (
			!options.wait ||
			(action === "cleanup"
				? result.operation.machineCleanup === "completed"
				: ["ready", "failed"].includes(result.operation.phase)) ||
			Date.now() >= deadline
		) {
			return result;
		}
		await delay(2000);
	}
}

export function createSandboxRecipeCommand(): Command {
	const command = new Command("sandbox-recipe").description(
		"Approve native Boat setup recipes (NOT OCI import or verified task-supervisor isolation)",
	);
	const base = (name: string) =>
		command
			.command(name)
			.requiredOption("--org <id>", "Pinned owning organization ID")
			.option("--json", "Print metadata JSON only");
	const execute =
		(action: "prepare" | "status" | "advance" | "cleanup" | "activate") =>
		async (
			projectId: string,
			operationOrOptions: string | RecipeOptions,
			maybeOptions?: RecipeOptions,
		) => {
			try {
				const operationId =
					typeof operationOrOptions === "string"
						? operationOrOptions
						: undefined;
				const options =
					typeof operationOrOptions === "string"
						? maybeOptions!
						: operationOrOptions;
				const result = await runSandboxRecipe(
					action,
					projectId,
					options,
					operationId,
				);
				console.log(JSON.stringify(result, null, 2));
				if (action !== "cleanup" && result.operation.phase === "failed") {
					process.exitCode = 1;
				}
			} catch (error) {
				if (!(error instanceof ApiClientError)) {
					throw error;
				}
				console.error(`Error: ${error.message}`);
				process.exitCode = 1;
			}
		};
	base("prepare <projectId>")
		.description(
			"Persist a confirmed secret-free native recipe; does not create a remote machine yet",
		)
		.requiredOption(
			"--confirm <projectId>",
			"Approve these exact project-scoped source bytes",
		)
		.requiredOption(
			"--setup <file>",
			"Secret-free UTF-8 setup script (32 KiB max)",
		)
		.requiredOption(
			"--source-digest <sha256>",
			"Previously approved exact script SHA-256, prefixed sha256:",
		)
		.requiredOption(
			"--artifact <name=file...>",
			"Private immutable files (max 2 MiB each / 4 MiB total), never environment credentials",
		)
		.requiredOption(
			"--runtime-bundle <name>",
			"Which artifact contains the approved agent runtime bundle",
		)
		.requiredOption(
			"--cli-versions <file>",
			"JSON object of approved pinned CLI versions (not measured attestation)",
		)
		.requiredOption(
			"--idempotency-key <key>",
			"Stable account/project operation key; reuse after lost responses",
		)
		.action(execute("prepare"));
	base("status <projectId> <operationId>")
		.description(
			"Read metadata and provenance; never source bytes or credentials",
		)
		.action(execute("status"));
	base("advance <projectId> <operationId>")
		.description(
			"Perform a leased provisioning step: one small noEnv machine, 600s TTL, 10 minute operation deadline",
		)
		.requiredOption(
			"--confirm <projectId>",
			"Approve provisioning in this exact project",
		)
		.option(
			"--wait",
			"Advance and poll the same durable operation for at most 10 minutes",
		)
		.action(execute("advance"));
	base("cleanup <projectId> <operationId>")
		.description(
			"Delete only the owned builder machine; retain its independent approved named snapshot",
		)
		.requiredOption("--confirm <projectId>", "Confirm exact owning project ID")
		.requiredOption("--cleanup-confirmation <text>", "Must be DELETE")
		.option("--wait", "Poll owned machine deletion for at most 10 minutes")
		.action(execute("cleanup"));
	base("activate <projectId> <operationId>")
		.description(
			"Select a completed native software recipe for this project, without claiming task-supervisor isolation or enabling product flags",
		)
		.requiredOption("--confirm <projectId>", "Confirm exact owning project ID")
		.option(
			"--expected-revision <revision>",
			"Activate only if the project's sandbox policy is still at this revision",
		)
		.action(execute("activate"));
	return command;
}
