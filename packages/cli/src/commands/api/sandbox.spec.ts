import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	createSandboxCommand,
	readSandboxStdin,
	runSandboxOperator,
	sandboxOperatorOutput,
} from "./sandbox.js";

import type { SandboxOperatorAction } from "./sandbox.js";
import type * as ApiClientModule from "@/lib/api-client.js";

const mocks = vi.hoisted(() => ({
	client: vi.fn(),
	post: vi.fn(),
	get: vi.fn(),
}));
vi.mock("@/lib/api-client.js", async (original) => ({
	...(await original<typeof ApiClientModule>()),
	getApiClient: mocks.client,
}));
const options = {
	org: "org-fixture",
	confirm: "project-fixture",
	sandboxConfirm: "task-fixture",
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.client.mockResolvedValue({ POST: mocks.post, GET: mocks.get });
	mocks.post.mockResolvedValue({
		response: new Response(null, { status: 200 }),
		data: {
			ok: true,
			command: "raw-secret-command",
			content: "raw-secret-content",
			stdout: "raw-secret-output",
			process: {
				id: "stable-process",
				pid: 42,
				status: "running",
				exitCode: null,
				startedAt: "fixture",
				command: "raw-secret-command",
				env: { SECRET: "raw-secret-env" },
			},
		},
	});
	mocks.get.mockResolvedValue({
		response: new Response(null, { status: 200 }),
		data: {
			sandboxes: [
				{
					id: "record",
					externalId: "task-fixture",
					status: "running",
					command: "raw-secret-command",
				},
			],
		},
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = undefined;
});

function sandboxCliTests() {
	test("registers the minimal generic operator workflow without recipe/capability flags", () => {
		const command = createSandboxCommand();
		expect(command.commands.map((item) => item.name())).toEqual([
			"list",
			"guards",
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
		]);
		expect(command.helpInformation()).not.toContain("cap-add");
	});
	test.each(["launch", "resume"] as const)(
		"%s sends --machine-type, and nothing without it",
		async (action) => {
			const run = createSandboxCommand();
			vi.spyOn(console, "log").mockImplementation(() => undefined);
			const args = [
				action,
				"project-fixture",
				"task-fixture",
				"--org",
				options.org,
				"--confirm",
				options.confirm,
				"--sandbox-confirm",
				options.sandboxConfirm,
			];
			await run.parseAsync([...args, "--machine-type", "large"], {
				from: "user",
			});
			await createSandboxCommand().parseAsync(args, { from: "user" });
			expect(mocks.post.mock.calls.map(([, { body }]) => body)).toEqual([
				{
					organizationId: options.org,
					confirmation: options.confirm,
					sandboxConfirmation: options.sandboxConfirm,
					machineType: "large",
				},
				{
					organizationId: options.org,
					confirmation: options.confirm,
					sandboxConfirmation: options.sandboxConfirm,
				},
			]);
		},
	);
	test.each(["xlarge", "", "Large"])(
		"a wrong --machine-type %j fails locally with the allowed sizes",
		async (machineType) => {
			await expect(
				runSandboxOperator("launch", "project-fixture", "task-fixture", {
					...options,
					machineType,
				}),
			).rejects.toMatchObject({
				status: 400,
				message: "--machine-type must be one of: small, default, large",
			});
			expect(mocks.client).not.toHaveBeenCalled();
		},
	);
	test("every other action refuses --machine-type", async () => {
		for (const command of createSandboxCommand().commands) {
			const hasOption = command.options.some(
				({ long }) => long === "--machine-type",
			);
			const starts = ["launch", "resume"].includes(command.name());
			expect([command.name(), hasOption]).toEqual([command.name(), starts]);
			if (!starts && command.name() !== "list") {
				await expect(
					runSandboxOperator(
						command.name() as SandboxOperatorAction,
						"project-fixture",
						"task-fixture",
						{ ...options, confirmation: "DELETE", machineType: "large" },
					),
				).rejects.toThrow("only for launch and resume");
			}
		}
		expect(mocks.client).not.toHaveBeenCalled();
	});
	test("wrong target confirmation is rejected before auth or consuming stdin", async () => {
		const stdin = vi.fn().mockResolvedValue("private-stdin");
		await expect(
			runSandboxOperator(
				"files-write",
				"project-fixture",
				"task-fixture",
				{
					...options,
					confirm: "other",
					path: "/home/user/private",
					stdin: true,
				},
				stdin,
			),
		).rejects.toThrow("exact project");
		expect(stdin).not.toHaveBeenCalled();
		expect(mocks.client).not.toHaveBeenCalled();
	});
	test("reserved builds and destroy without DELETE fail locally", async () => {
		await expect(
			runSandboxOperator("info", "project-fixture", "ploy-build:fixture", {
				...options,
				sandboxConfirm: "ploy-build:fixture",
			}),
		).rejects.toThrow("Reserved");
		await expect(
			runSandboxOperator("destroy", "project-fixture", "task-fixture", options),
		).rejects.toThrow("DELETE");
		expect(mocks.post).not.toHaveBeenCalled();
	});
	test("files-write consumes bounded stdin and transmits content only in private JSON body", async () => {
		const stdin = vi.fn().mockResolvedValue("private-stdin-secret");
		const result = await runSandboxOperator(
			"files-write",
			"project-fixture",
			"task-fixture",
			{ ...options, path: "/home/user/credential.json", stdin: true },
			stdin,
		);
		expect(stdin).toHaveBeenCalledWith(1024 * 1024);
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-operations/{sandboxId}/files-write",
			expect.objectContaining({
				params: expect.objectContaining({
					path: { projectId: "project-fixture", sandboxId: "task-fixture" },
				}),
				body: {
					organizationId: "org-fixture",
					confirmation: "project-fixture",
					sandboxConfirmation: "task-fixture",
					path: "/home/user/credential.json",
					content: "private-stdin-secret",
				},
			}),
		);
		expect(mocks.post.mock.calls[0][1].body.command).toBeUndefined();
		expect(JSON.stringify(result)).not.toContain("secret");
	});
	test("file data cannot be supplied as argv and process IDs must be stable", async () => {
		await expect(
			runSandboxOperator("files-write", "project-fixture", "task-fixture", {
				...options,
				path: "/tmp/file",
			}),
		).rejects.toThrow("--stdin");
		await expect(
			runSandboxOperator("process-start", "project-fixture", "task-fixture", {
				...options,
				command: "node /home/user/proof.mjs",
			}),
		).rejects.toThrow("stable");
		expect(mocks.post).not.toHaveBeenCalled();
	});
	test("command-stdin is distinct from process stdin and metadata never echoes command", async () => {
		const stdin = vi.fn().mockResolvedValue("node /home/user/operator.mjs");
		const result = await runSandboxOperator(
			"process-start",
			"project-fixture",
			"task-fixture",
			{ ...options, commandStdin: true, processId: "stable-process" },
			stdin,
		);
		expect(stdin).toHaveBeenCalledWith(65536);
		expect(mocks.post.mock.calls[0][1].body).toMatchObject({
			command: "node /home/user/operator.mjs",
			processId: "stable-process",
		});
		expect(JSON.stringify(result)).not.toContain("raw-secret");
	});
	test("exec rejects ambiguous input and oversized timeout, and hides output by default", async () => {
		await expect(
			runSandboxOperator("exec", "project-fixture", "task-fixture", {
				...options,
				command: "true",
				commandStdin: true,
			}),
		).rejects.toThrow("exactly one");
		await expect(
			runSandboxOperator("exec", "project-fixture", "task-fixture", {
				...options,
				command: "true",
				timeoutMs: "86400000",
			}),
		).rejects.toThrow("bound");
		const result = await runSandboxOperator(
			"exec",
			"project-fixture",
			"task-fixture",
			{ ...options, command: "true" },
		);
		expect(result).not.toHaveProperty("stdout");
		expect(result).not.toHaveProperty("command");
	});
	test("process logs need explicit sensitive-output consent", async () => {
		await expect(
			runSandboxOperator("process-logs", "project-fixture", "task-fixture", {
				...options,
				processId: "stable-process",
			}),
		).rejects.toThrow("--reveal-output");
		expect(mocks.post).not.toHaveBeenCalled();
		await runSandboxOperator(
			"process-logs",
			"project-fixture",
			"task-fixture",
			{
				...options,
				processId: "stable-process",
				revealOutput: true,
				maxBytes: "128",
				offset: "10",
			},
		);
		expect(mocks.post.mock.calls[0][1].body).toMatchObject({
			revealOutput: true,
			maxBytes: 128,
			offset: 10,
		});
	});
	test("state and listing whitelist metadata even if an older server returns raw commands", async () => {
		const result = await runSandboxOperator(
			"process-get",
			"project-fixture",
			"task-fixture",
			{ ...options, processId: "stable-process" },
		);
		expect(JSON.stringify(result)).not.toContain("raw-secret");
		const listed = await runSandboxOperator(
			"list",
			"project-fixture",
			undefined,
			{ org: "org-fixture" },
		);
		expect(JSON.stringify(listed)).not.toContain("raw-secret");
		expect(mocks.get).toHaveBeenCalledOnce();
	});
	test("unknown transport errors are redacted by the real command action and never retried", async () => {
		mocks.post.mockRejectedValueOnce(new Error("raw-secret-provider-error"));
		const error = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		await createSandboxCommand().parseAsync(
			[
				"exec",
				"project-fixture",
				"task-fixture",
				"--org",
				"org-fixture",
				"--confirm",
				"project-fixture",
				"--sandbox-confirm",
				"task-fixture",
				"--command",
				"true",
			],
			{ from: "user" },
		);
		expect(JSON.stringify(error.mock.calls)).not.toContain("raw-secret");
		expect(mocks.post).toHaveBeenCalledOnce();
		expect(process.exitCode).toBe(1);
	});
	test.each([
		["refused", 1],
		["accepted", 0],
		["none", 0],
		["private-provider-text", 0],
	])(
		"destroy with deletion %s: %i line(s) on stderr, exit 0",
		async (deletion, lines) => {
			mocks.post.mockResolvedValueOnce({
				response: new Response(null, { status: 200 }),
				data: { ok: true, action: "destroy", deletion },
			});
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			await createSandboxCommand().parseAsync(
				[
					"destroy",
					"project-fixture",
					"task-fixture",
					"--org",
					"org-fixture",
					"--confirm",
					"project-fixture",
					"--sandbox-confirm",
					"task-fixture",
					"--confirmation",
					"DELETE",
					"--json",
				],
				{ from: "user" },
			);
			expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual({
				ok: true,
				action: "destroy",
				...(deletion === "private-provider-text" ? {} : { deletion }),
			});
			expect(error).toHaveBeenCalledTimes(lines);
			expect(process.exitCode).toBeUndefined();
		},
	);
	test("bounded stdin reader never returns an oversized secret payload", async () => {
		async function* input() {
			yield "abc";
			yield "def";
		}
		await expect(readSandboxStdin(5, input())).rejects.toThrow("limit");
		await expect(readSandboxStdin(6, input())).resolves.toBe("abcdef");
	});
	test("only explicit reveal output exposes stdout/log chunks", () => {
		expect(
			sandboxOperatorOutput(
				"exec",
				{ stdout: "sensitive", command: "hidden" },
				false,
			),
		).not.toHaveProperty("stdout");
		expect(
			sandboxOperatorOutput(
				"exec",
				{ stdout: "sensitive", command: "hidden" },
				true,
			),
		).toMatchObject({ stdout: "sensitive" });
		expect(
			sandboxOperatorOutput("process-logs", { chunk: "sensitive" }, false),
		).not.toHaveProperty("chunk");
	});
}
describe("project sandbox operator CLI", sandboxCliTests);

describe("operator guards", () => {
	const run = async (...args: string[]) => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		await createSandboxCommand().parseAsync(args, { from: "user" });
		return {
			error: error.mock.calls.flat().join("\n"),
			log: log.mock.calls.flat().join("\n"),
		};
	};
	const target = [
		"project-fixture",
		"task-fixture",
		"--org",
		"org-fixture",
		"--confirm",
		"project-fixture",
		"--sandbox-confirm",
		"task-fixture",
	];
	const DESTROY = ["destroy", ...target, "--confirmation", "DELETE"];
	const COMMANDS: [string, string, string[]][] = [
		["exec", "requireRunning", ["--command", "true", "--require-running"]],
		[
			"process-start",
			"requireRunning",
			["--command", "true", "--process-id", "p", "--require-running"],
		],
		[
			"process-kill",
			"requireRunning",
			["--process-id", "p", "--require-running"],
		],
		["resume", "resumeOnly", ["--resume-only"]],
		[
			"destroy",
			"confirmErasure",
			["--confirmation", "DELETE", "--confirm-erasure"],
		],
	];
	test.each(COMMANDS)(
		"%s sends %s only if asked, and once",
		async (action, guard, flags) => {
			await run(action, ...target, ...flags);
			await run(action, ...target, ...flags.slice(0, -1));
			expect(mocks.post).toHaveBeenCalledTimes(2);
			const [guarded, plain] = mocks.post.mock.calls.map(
				([, { body }]) => body as Record<string, unknown>,
			);
			expect(guarded).toEqual({ ...plain, [guard]: true });
			expect(plain).not.toHaveProperty(guard);
		},
	);
	test("files-write sends its guard", async () => {
		await runSandboxOperator(
			"files-write",
			"project-fixture",
			"task-fixture",
			{ ...options, path: "/a", stdin: true, requireRunning: true },
			async () => "a",
		);
		expect(mocks.post.mock.calls[0][1].body.requireRunning).toBe(true);
	});
	test("a guard on another action or with a size fails locally", async () => {
		for (const [action, extra] of [
			["stop", { requireRunning: true }],
			["launch", { resumeOnly: true }],
			["resume", { resumeOnly: true, machineType: "small" }],
		] as const) {
			await expect(
				runSandboxOperator(action, "project-fixture", "task-fixture", {
					...options,
					...extra,
				}),
			).rejects.toThrow();
		}
		expect(mocks.post).not.toHaveBeenCalled();
	});
	test("a refusal is shown, not repeated, and exits 1", async () => {
		mocks.post.mockResolvedValue({
			response: new Response(null, { status: 409 }),
			error: { message: "Sandbox is not running; nothing was started or sent" },
		});
		const { error } = await run("exec", ...target, ...COMMANDS[0][2]);
		expect(error).toBe(
			"Error: Sandbox operator request failed: Sandbox is not running; nothing was started or sent",
		);
		expect(mocks.post).toHaveBeenCalledOnce();
		expect(process.exitCode).toBe(1);
	});
	test.each([
		[{ deletion: "accepted", erased: true }, undefined],
		[{ deletion: "accepted" }, 1],
		[{ deletion: "none" }, 1],
		[{ deletion: "refused", erased: true }, 1],
	])("destroy --confirm-erasure with %j exits %s", async (data, exitCode) => {
		mocks.post.mockResolvedValue({
			response: new Response(null, { status: 200 }),
			data: { ok: true, ...data },
		});
		const { log } = await run(...DESTROY, "--confirm-erasure");
		expect(process.exitCode).toBe(exitCode);
		expect(JSON.parse(log).erased).toBe(exitCode ? undefined : true);
	});
	test("guards prints what this Ploy supports", async () => {
		const guards = ["project-fixture", "--org", "org-fixture"];
		mocks.get.mockResolvedValueOnce({
			response: new Response(null, { status: 200 }),
			data: { guards: ["resume-only"] },
		});
		expect(JSON.parse((await run("guards", ...guards)).log)).toEqual({
			guards: ["resume-only"],
		});
		expect(process.exitCode).toBeUndefined();
		mocks.get.mockResolvedValueOnce({
			response: new Response(null, { status: 404 }),
		});
		expect((await run("guards", ...guards)).error).toContain(
			"does not support guards",
		);
		expect(process.exitCode).toBe(1);
	});
});
