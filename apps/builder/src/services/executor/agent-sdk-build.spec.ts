import { exec, execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { packArtifact } from "@/agent/artifact.js";
import { runningDeployments } from "@/services/lock-manager.js";
import { addLogEntry } from "@/utils/add-log-entry.js";

import { BuildProcessFailedError, executeBuild } from "./sandbox.js";

import type * as SandboxControl from "@meetploy/tools/sandbox-control";
import type * as FileSystem from "node:fs/promises";

const { request, findDeployment, workspace } = vi.hoisted(() => ({
	request: vi.fn(),
	findDeployment: vi.fn(),
	workspace: { bundle: "" },
}));
vi.mock("@meetploy/cache", () => ({
	redisClient: {
		get: () => Promise.resolve(null),
		set: () => Promise.resolve("OK"),
		del: () => Promise.resolve(1),
	},
}));
vi.mock("@meetploy/db", () => ({
	db: { query: { deployment: { findFirst: findDeployment } } },
	getGitHubAppInstallationToken: () =>
		Promise.resolve("synthetic-readonly-token"),
	renewLock: () => Promise.resolve(true),
}));
vi.mock("../lock-manager.js", () => ({ runningDeployments: new Map() }));
vi.mock("@/services/build-project.js", () => ({ buildProject: vi.fn() }));
vi.mock("@/utils/add-log-entry.js", () => ({ addLogEntry: vi.fn() }));
vi.mock("@meetploy/tools/sandbox-control", async (original) => ({
	...(await original<typeof SandboxControl>()),
	requestSandbox: request,
}));
vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof FileSystem>();
	return {
		...actual,
		readFile: (...args: Parameters<typeof FileSystem.readFile>) =>
			args[0] instanceof URL && args[0].pathname.endsWith("/build-agent.cjs")
				? actual.readFile(workspace.bundle, "utf8")
				: actual.readFile(...args),
	};
});
const { readFile } =
	await vi.importActual<typeof FileSystem>("node:fs/promises");

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
let root: string;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "agent-sdk-build-"));
	await run(
		process.execPath,
		[
			createRequire(import.meta.url).resolve("tsx/cli"),
			fileURLToPath(new URL("../../agent/bundle.ts", import.meta.url)),
		],
		{ cwd: root },
	);
	workspace.bundle = join(root, "dist/agent/build-agent.cjs");
}, 60_000);
afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

/** Commits a worker project that uses this repository's CLI, without a network. */
async function commitProject(
	directory: string,
	ployYaml: string,
): Promise<string> {
	const cli = `link:${join(repoRoot, "packages/cli")}`;
	const files = {
		"ploy.yaml": ployYaml,
		"package.json": JSON.stringify({
			name: "fixture",
			private: true,
			dependencies: { "@meetploy/cli": cli },
		}),
		"pnpm-lock.yaml": `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      '@meetploy/cli':
        specifier: ${cli}
        version: ${cli}
`,
		"src/index.ts":
			'export default { fetch: () => new Response("built by the agent") };\n',
	};
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(directory, path)), { recursive: true });
		await writeFile(join(directory, path), content);
	}
	await copyFile(
		join(repoRoot, ".tool-versions"),
		join(directory, ".tool-versions"),
	);
	const git = (...args: string[]) =>
		run(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.invalid",
				"-c",
				"commit.gpgsign=false",
				...args,
			],
			{ cwd: directory },
		);
	await git("init", "--initial-branch=main");
	await git("add", ".");
	await git("commit", "-m", "fixture");
	return (await git("rev-parse", "HEAD")).stdout.trim();
}

/** Answers the sandbox calls from a local directory and runs the build there. */
function localSandbox(home: string, runAgent = true) {
	let logs = Buffer.alloc(0);
	let finished: Promise<number> = Promise.resolve(0);
	request.mockImplementation(
		async (_id: string, action: string, body: Record<string, unknown>) => {
			switch (action) {
				case "files/write":
					await writeFile(join(home, String(body.path)), String(body.content));
					return Response.json({});
				case "processes/start":
					if (!runAgent) {
						return Response.json({ id: "agent" });
					}
					finished = new Promise((resolve) => {
						exec(
							String(body.command),
							{ cwd: home, maxBuffer: 16 * 1024 * 1024 },
							(error, stdout, stderr) => {
								logs = Buffer.from(stdout + stderr);
								resolve(error ? 1 : 0);
							},
						);
					});
					return Response.json({ id: "agent" });
				case "processes/peek":
					return Response.json({
						process: { status: "completed", exitCode: await finished },
					});
				case "processes/logs": {
					const offset = Number(body.offset);
					const chunk = logs.subarray(offset, offset + Number(body.maxBytes));
					return Response.json({
						chunk: chunk.toString("base64"),
						nextOffset: offset + chunk.length,
					});
				}
				case "files/download":
					return new Response(
						new Uint8Array(await readFile(join(home, String(body.path)))),
					);
				default:
					return Response.json({});
			}
		},
	);
}

let directory: string;
let home: string;

beforeEach(async () => {
	vi.clearAllMocks();
	directory = await mkdtemp(join(root, "build-"));
	home = join(directory, "home");
	await mkdir(home);
	vi.stubEnv("BUILD_EXECUTOR", "sandbox");
	vi.stubEnv("BUILD_EXECUTOR_ORGANIZATIONS", "");
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "synthetic-control-token");
	vi.stubEnv("BUILD_DIR", join(directory, "artifacts"));
	runningDeployments.set("deployment", {
		deploymentId: "deployment",
		lockKey: "deployment",
		lockOwner: "attempt",
		buildLockKey: "branch",
		buildLockOwner: "attempt",
	});
});

async function execute(cloneUrl: string, commitSha: string) {
	findDeployment.mockResolvedValue({
		branch: "main",
		commitSha,
		project: { organizationId: "org", repository: { cloneUrl } },
	});
	return await executeBuild(
		"repo",
		"deployment",
		commitSha,
		{},
		"dynamic",
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		"project",
	);
}

describe("a project with agentSDK, built by the real agent", () => {
	async function build(ployYaml: string) {
		const source = join(directory, "source");
		const commitSha = await commitProject(source, ployYaml);
		localSandbox(home);
		return await execute(`file://${source}`, commitSha);
	}

	test("comes back with every name Ploy adds, next to the project's own", async () => {
		const result = await build(
			"kind: worker\nagentSDK: true\nmain: src/index.ts\nstate:\n  SESSIONS: sessions\n",
		);

		expect(result.success).toBe(true);
		expect(
			await readFile(join(result.outputDir, "index.js"), "utf8"),
		).toContain("built by the agent");
		expect(result.ployConfig).toMatchObject({
			agentSDK: true,
			ai: true,
			state: { PLOY_AGENT_STATE: "ploy_agent_state", SESSIONS: "sessions" },
			fs: { PLOY_AGENT_FILES: "ploy_agent_files" },
			workflow: { PLOY_AGENT_WORKFLOW: "ploy_agent_run" },
			timer: { PLOY_AGENT_SCHEDULER: "ploy_agent_scheduler" },
		});
	}, 60_000);

	test("fails when ploy.yaml itself holds a name Ploy adds, even with the same value", async () => {
		await expect(
			build(
				"kind: worker\nagentSDK: true\nmain: src/index.ts\nstate:\n  PLOY_AGENT_STATE: ploy_agent_state\n",
			),
		).rejects.toThrow(BuildProcessFailedError);

		expect(
			vi.mocked(addLogEntry).mock.calls.map(([, , message]) => message),
		).toContain(
			"Reserved state binding name 'PLOY_AGENT_STATE' in ploy.yaml. Bindings starting with 'PLOY_' are managed by Ploy and cannot be defined in ploy.yaml.",
		);
	}, 60_000);
});

// The customer's code runs next to the agent and can write this result itself.
describe("the config a build sends back", () => {
	async function receive(ployConfig: Record<string, unknown>) {
		const checkout = join(directory, "checkout");
		await mkdir(join(checkout, "output"), { recursive: true });
		await writeFile(join(checkout, "output/index.js"), "export default {};");
		await writeFile(
			join(checkout, "result.json"),
			JSON.stringify({ version: 1, outputDir: "output", ployConfig }),
		);
		await packArtifact(
			join(home, "result.pack"),
			{
				"result.json": join(checkout, "result.json"),
				output: join(checkout, "output"),
			},
			checkout,
		);
		localSandbox(home, false);
		return (
			await execute("https://github.com/fixture/repo.git", "a".repeat(40))
		).ployConfig;
	}

	test.each([
		[
			"Ploy's own name without agentSDK",
			{ state: { PLOY_AGENT_STATE: "ploy_agent_state" } },
			"Reserved state binding name 'PLOY_AGENT_STATE' in ploy.yaml",
		],
		[
			"Ploy's own name with agentSDK off",
			{
				agentSDK: false,
				timer: { PLOY_AGENT_SCHEDULER: "ploy_agent_scheduler" },
			},
			"Reserved timer binding name 'PLOY_AGENT_SCHEDULER' in ploy.yaml",
		],
		[
			"Ploy's own name with another state",
			{ agentSDK: true, state: { PLOY_AGENT_STATE: "sessions" } },
			"Reserved state binding name 'PLOY_AGENT_STATE' in ploy.yaml",
		],
		[
			"Ploy's own name with another file storage",
			{ agentSDK: true, fs: { PLOY_AGENT_FILES: { name: "uploads" } } },
			"Reserved fs binding name 'PLOY_AGENT_FILES' in ploy.yaml",
		],
		[
			"Ploy's own name with other workflow settings",
			{
				agentSDK: true,
				workflow: {
					PLOY_AGENT_WORKFLOW: { name: "ploy_agent_run", timeout: 60 },
				},
			},
			"Reserved workflow binding name 'PLOY_AGENT_WORKFLOW' in ploy.yaml",
		],
		[
			"Ploy's own name for another kind of resource",
			{ agentSDK: true, db: { PLOY_AGENT_STATE: "ploy_agent_state" } },
			"Reserved db binding name 'PLOY_AGENT_STATE' in ploy.yaml",
		],
		[
			"a reserved name Ploy never adds",
			{ agentSDK: true, timer: { PLOY_OTHER: "ploy_agent_scheduler" } },
			"Reserved timer binding name 'PLOY_OTHER' in ploy.yaml",
		],
	])("is refused with %s", async (_case, config, message) => {
		await expect(receive({ kind: "worker", ...config })).rejects.toThrow(
			`${message}. Bindings starting with 'PLOY_' are managed by Ploy and cannot be defined in ploy.yaml.`,
		);
	});

	test("is unchanged without agentSDK", async () => {
		const config = {
			kind: "worker",
			ai: false,
			state: { STATE: "default" },
			fs: { FILES: { name: "uploads", max_object_size: "10MB" } },
			workflow: { FLOW: { name: "flow", timeout: 60 } },
			timer: { TIMER: "timer" },
		};
		expect(await receive(config)).toEqual(config);
	});
});
