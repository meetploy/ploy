/* eslint-disable no-console */
import { Command } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import { isSandboxMachineType, SANDBOX_MACHINE_TYPES } from "@meetploy/shared";

export type SandboxOperatorAction =
	| "list"
	| "launch"
	| "resume"
	| "stop"
	| "destroy"
	| "info"
	| "exec"
	| "files-write"
	| "process-start"
	| "process-get"
	| "process-kill"
	| "process-logs";
export interface SandboxOperatorOptions {
	org: string;
	confirm?: string;
	sandboxConfirm?: string;
	confirmation?: string;
	command?: string;
	commandStdin?: boolean;
	stdin?: boolean;
	path?: string;
	cwd?: string;
	processId?: string;
	timeoutMs?: string;
	offset?: string;
	maxBytes?: string;
	revealOutput?: boolean;
	json?: boolean;
	status?: string;
	includeDestroyed?: boolean;
	machineType?: string;
	requireRunning?: boolean;
	resumeOnly?: boolean;
	confirmErasure?: boolean;
}
/** Which actions take which condition. */
const GUARDS = {
	requireRunning: ["exec", "files-write", "process-start", "process-kill"],
	resumeOnly: ["resume"],
	confirmErasure: ["destroy"],
} as const satisfies Record<string, readonly SandboxOperatorAction[]>;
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

export async function readSandboxStdin(
	maxBytes: number,
	input: AsyncIterable<string | Uint8Array> = process.stdin,
): Promise<string> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of input) {
		const buffer = Buffer.from(chunk);
		bytes += buffer.length;
		if (bytes > maxBytes) {
			throw new ApiClientError("Sandbox stdin exceeds the input limit", 413);
		}
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}
function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
function pick(value: unknown, keys: string[]) {
	const item = record(value);
	return Object.fromEntries(
		keys.filter((key) => key in item).map((key) => [key, item[key]]),
	);
}
export function sandboxOperatorOutput(
	action: SandboxOperatorAction,
	value: unknown,
	reveal = false,
): Record<string, unknown> {
	const data = record(value);
	if (action === "list") {
		return {
			sandboxes: Array.isArray(data.sandboxes)
				? data.sandboxes.map((item) =>
						pick(item, [
							"id",
							"externalId",
							"status",
							"destroyedReason",
							"createdAt",
							"lastActiveAt",
						]),
					)
				: [],
		};
	}
	const result: Record<string, unknown> = { ok: data.ok === true, action };
	if (action === "exec") {
		Object.assign(
			result,
			pick(data, ["exitCode", "success", "truncated"]),
			reveal ? pick(data, ["stdout", "stderr"]) : {},
		);
	}
	if (
		action === "destroy" &&
		["accepted", "refused", "none"].includes(String(data.deletion))
	) {
		result.deletion = data.deletion;
		if (data.deletion === "accepted" && data.erased === true) {
			result.erased = true;
		}
	}
	if (action === "files-write") {
		Object.assign(result, pick(data, ["path", "bytes"]));
	}
	if (action === "process-start" || action === "process-get") {
		result.process =
			data.process === null
				? null
				: pick(data.process, ["id", "pid", "status", "exitCode", "startedAt"]);
	}
	if (action === "process-logs" && reveal) {
		Object.assign(result, pick(data, ["chunk", "nextOffset", "encoding"]));
	}
	if (["info", "launch", "resume"].includes(action)) {
		result.sandbox = pick(data.sandbox, ["id", "externalId", "status"]);
	}
	return result;
}
function integer(value: string | undefined, fallback: number, max: number) {
	const number = value === undefined ? fallback : Number(value);
	if (!Number.isInteger(number) || number < 1 || number > max) {
		throw new ApiClientError(
			"Sandbox numeric option is outside its allowed bound",
			400,
		);
	}
	return number;
}

export async function runSandboxOperator(
	action: SandboxOperatorAction,
	projectId: string,
	sandboxId: string | undefined,
	options: SandboxOperatorOptions,
	stdin: (limit: number) => Promise<string> = readSandboxStdin,
) {
	if (
		action !== "list" &&
		(!sandboxId ||
			options.confirm !== projectId ||
			options.sandboxConfirm !== sandboxId)
	) {
		throw new ApiClientError(
			"--confirm and --sandbox-confirm must match the exact project and external sandbox ID",
			400,
		);
	}
	if (sandboxId?.startsWith("ploy-build:")) {
		throw new ApiClientError(
			"Reserved platform build sandboxes are not operator task sandboxes",
			400,
		);
	}
	if (action === "destroy" && options.confirmation !== "DELETE") {
		throw new ApiClientError("Destroy requires --confirmation DELETE", 400);
	}
	if (options.machineType !== undefined) {
		if (action !== "launch" && action !== "resume") {
			throw new ApiClientError(
				"--machine-type is only for launch and resume",
				400,
			);
		}
		if (!isSandboxMachineType(options.machineType)) {
			throw new ApiClientError(
				`--machine-type must be one of: ${SANDBOX_MACHINE_TYPES.join(", ")}`,
				400,
			);
		}
	}
	const guards = (Object.keys(GUARDS) as (keyof typeof GUARDS)[]).filter(
		(guard) => options[guard],
	);
	for (const guard of guards) {
		if (!(GUARDS[guard] as readonly string[]).includes(action)) {
			throw new ApiClientError(`${guard} does not apply to ${action}`, 400);
		}
	}
	if (options.resumeOnly && options.machineType !== undefined) {
		throw new ApiClientError(
			"--resume-only keeps the machine's size; omit --machine-type",
			400,
		);
	}
	const body: Record<string, unknown> = {
		...Object.fromEntries(guards.map((guard) => [guard, true])),
		organizationId: options.org,
		confirmation: projectId,
		sandboxConfirmation: sandboxId,
	};
	if (action === "destroy") {
		body.cleanupConfirmation = "DELETE";
	}
	if (options.machineType !== undefined) {
		body.machineType = options.machineType;
	}
	if (action === "exec" || action === "process-start") {
		if (Boolean(options.command) === Boolean(options.commandStdin)) {
			throw new ApiClientError(
				"Choose exactly one --command (nonsecret only) or --command-stdin",
				400,
			);
		}
		body.command = options.commandStdin ? await stdin(65536) : options.command;
		if (
			typeof body.command !== "string" ||
			!body.command.trim() ||
			Buffer.byteLength(body.command) > 65536
		) {
			throw new ApiClientError(
				"Sandbox command is empty or exceeds 64 KiB",
				400,
			);
		}
		if (options.cwd) {
			body.cwd = options.cwd;
		}
	}
	if (action === "exec") {
		body.timeoutMs = integer(options.timeoutMs, 30000, 30000);
		body.revealOutput = options.revealOutput === true;
	}
	if (action === "files-write") {
		if (!options.stdin || !options.path) {
			throw new ApiClientError(
				"Files-write requires --path and --stdin; file contents are never command arguments",
				400,
			);
		}
		body.path = options.path;
		body.content = await stdin(1024 * 1024);
		if (Buffer.byteLength(String(body.content)) > 1024 * 1024) {
			throw new ApiClientError("Sandbox file exceeds 1 MiB", 413);
		}
	}
	if (action.startsWith("process-")) {
		if (
			!options.processId ||
			!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(options.processId)
		) {
			throw new ApiClientError("A stable safe --process-id is required", 400);
		}
		body.processId = options.processId;
	}
	if (action === "process-logs") {
		if (!options.revealOutput) {
			throw new ApiClientError(
				"Process logs may contain sensitive data; explicitly pass --reveal-output",
				400,
			);
		}
		const offset = Number(options.offset ?? "0");
		if (!Number.isSafeInteger(offset) || offset < 0) {
			throw new ApiClientError("Invalid process log offset", 400);
		}
		body.offset = offset;
		body.maxBytes = integer(options.maxBytes, 65536, 65536);
		body.revealOutput = true;
	}
	const client = await getApiClient();
	const params = {
		path: { projectId, sandboxId: sandboxId ?? "" },
		query: {
			organizationId: options.org,
			...(action === "list" && options.status
				? { status: options.status }
				: {}),
			...(action === "list" && options.includeDestroyed
				? { includeDestroyed: "true" }
				: {}),
		},
	};
	const response =
		action === "list"
			? await (client.GET as unknown as Request)(
					"/projects/{projectId}/operator-sandboxes",
					{ params },
				)
			: await (client.POST as unknown as Request)(
					`/projects/{projectId}/sandbox-operations/{sandboxId}/${action}`,
					{ params, body },
				);
	if (!response.response.ok || response.error || !response.data) {
		const { message } = record(response.error);
		if (guards.length > 0 && typeof message === "string") {
			throw new ApiClientError(
				`Sandbox operator request failed: ${message}`,
				response.response.status,
			);
		}
		throw new ApiClientError(
			"Sandbox operator request failed; inspect state before retrying, never blindly replay commands",
			response.response.status,
		);
	}
	return sandboxOperatorOutput(action, response.data, options.revealOutput);
}

export async function readSandboxGuards(
	projectId: string,
	organizationId: string,
): Promise<{ guards: string[] }> {
	const client = await getApiClient();
	const { data, error, response } = await (client.GET as unknown as Request)(
		"/projects/{projectId}/sandbox-guards",
		{ params: { path: { projectId }, query: { organizationId } } },
	);
	const { guards } = record(data);
	if (!response.ok || error || !Array.isArray(guards)) {
		throw new ApiClientError(
			response.status === 404
				? "Project not found, or this Ploy does not support guards"
				: "Could not read which guards this Ploy supports",
			response.status,
		);
	}
	return { guards: guards.map(String) };
}

export function createSandboxCommand(): Command {
	const root = new Command("sandbox").description(
		"Owner/admin project-scoped sandbox operations; never embed secrets in command text",
	);
	const execute =
		(action: SandboxOperatorAction) =>
		async (
			projectId: string,
			sandboxOrOptions: string | SandboxOperatorOptions,
			maybeOptions?: SandboxOperatorOptions,
		) => {
			const sandboxId =
				typeof sandboxOrOptions === "string" ? sandboxOrOptions : undefined;
			const options =
				typeof sandboxOrOptions === "string" ? maybeOptions! : sandboxOrOptions;
			try {
				const result = await runSandboxOperator(
					action,
					projectId,
					sandboxId,
					options,
				);
				if (
					action === "process-logs" &&
					!options.json &&
					typeof result.chunk === "string"
				) {
					process.stdout.write(Buffer.from(result.chunk, "base64"));
				} else {
					console.log(JSON.stringify(result, null, 2));
				}
				if (result.deletion === "refused") {
					console.error(
						"The sandbox is stopped, but the sandbox provider refused to delete its machine and files. Ploy keeps trying.",
					);
				}
				if (options.confirmErasure && result.erased !== true) {
					console.error(
						"The sandbox provider did not confirm that the machine and its files are erased.",
					);
					process.exitCode = 1;
				}
				if (action === "exec" && result.success === false) {
					process.exitCode = 1;
				}
			} catch (error) {
				console.error(
					error instanceof ApiClientError
						? `Error: ${error.message}`
						: "Sandbox outcome uncertain; inspect state before retrying. No source or provider output is shown.",
				);
				process.exitCode = 1;
			}
		};
	root
		.command("list <projectId>")
		.requiredOption("--org <id>", "Pinned owning organization ID")
		.option("--json", "Metadata JSON")
		.option(
			"--status <status>",
			"Only sandboxes in this status (provisioning, running, sleeping, stopped, destroyed)",
		)
		.option("--include-destroyed", "Also list destroyed sandboxes")
		.action(execute("list"));
	root
		.command("guards <projectId>")
		.description(
			"Which conditions (--require-running, --resume-only, --confirm-erasure, --expected-revision) this Ploy supports now",
		)
		.requiredOption("--org <id>", "Pinned owning organization ID")
		.option("--json", "Metadata JSON")
		.action(async (projectId: string, options: { org: string }) => {
			try {
				console.log(
					JSON.stringify(
						await readSandboxGuards(projectId, options.org),
						null,
						2,
					),
				);
			} catch (error) {
				console.error(
					error instanceof ApiClientError
						? `Error: ${error.message}`
						: "Could not read which guards this Ploy supports",
				);
				process.exitCode = 1;
			}
		});
	for (const action of [
		"launch",
		"resume",
		"stop",
		"destroy",
		"info",
		"exec",
		"files-write",
		"process-start",
		"process-get",
		"process-kill",
		"process-logs",
	] as const) {
		const command = root
			.command(`${action} <projectId> <sandboxId>`)
			.requiredOption("--org <id>", "Pinned owning organization ID")
			.requiredOption("--confirm <projectId>", "Confirm exact project ID")
			.requiredOption(
				"--sandbox-confirm <sandboxId>",
				"Confirm exact external sandbox ID",
			)
			.option(
				"--json",
				"Metadata JSON; sensitive output only with explicit opt-in",
			);
		if (action === "launch" || action === "resume") {
			command.option(
				"--machine-type <size>",
				`Machine size if this starts the sandbox (${SANDBOX_MACHINE_TYPES.join(", ")}); a running sandbox keeps its size`,
			);
		}
		if (action === "resume") {
			command.option(
				"--resume-only",
				"Go on with the existing machine in its own size, or fail; never create one",
			);
		}
		if ((GUARDS.requireRunning as readonly string[]).includes(action)) {
			command.option(
				"--require-running",
				"Fail if the sandbox is not running, instead of starting it",
			);
		}
		if (action === "destroy") {
			command
				.requiredOption(
					"--confirmation <text>",
					"Must be DELETE; permanently removes this sandbox and disk",
				)
				.option(
					"--confirm-erasure",
					"Wait for the provider to report the erase as completed; exit 1 if it does not in time",
				);
		}
		if (action === "exec" || action === "process-start") {
			command
				.option(
					"--command <command>",
					"Nonsecret command only; use private files for secrets",
				)
				.option(
					"--command-stdin",
					"Read command text from stdin; does NOT supply process stdin",
				)
				.option("--cwd <path>", "Working directory inside the sandbox");
		}
		if (action === "exec") {
			command
				.option(
					"--timeout-ms <ms>",
					"Bounded synchronous exec timeout, max 30000",
					"30000",
				)
				.option(
					"--reveal-output",
					"Explicitly show potentially sensitive stdout/stderr",
				);
		}
		if (action === "files-write") {
			command
				.requiredOption("--path <path>", "Destination path inside this sandbox")
				.requiredOption(
					"--stdin",
					"Read confidential UTF-8 file contents from stdin, max 1 MiB",
				);
		}
		if (action.startsWith("process-")) {
			command.requiredOption(
				"--process-id <id>",
				"Stable process ID; same ID must never launch a different command",
			);
		}
		if (action === "process-logs") {
			command
				.requiredOption(
					"--reveal-output",
					"Explicitly consent to sensitive process log output",
				)
				.option("--offset <bytes>", "Byte offset", "0")
				.option(
					"--max-bytes <bytes>",
					"Maximum log bytes, up to 65536",
					"65536",
				);
		}
		command.action(execute(action));
	}
	return root;
}
