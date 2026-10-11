import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { packArtifact } from "@/agent/artifact.js";
import { logSchema } from "@/agent/protocol.js";
import { runningDeployments } from "@/services/lock-manager.js";
import { addLogEntry } from "@/utils/add-log-entry.js";

import { SandboxControlError } from "@meetploy/tools/sandbox-control";

import {
	AGENT_COMMAND,
	cancelBuild,
	executeBuild,
	isTransientSandboxError,
	PROCESS_START_TIMEOUT_MS,
	TransferStalledError,
} from "./sandbox.js";

import type * as SandboxControl from "@meetploy/tools/sandbox-control";
import type * as FileSystem from "node:fs/promises";

const {
	request,
	localBuild,
	findDeployment,
	token,
	renew,
	cacheGet,
	cacheSet,
} = vi.hoisted(() => ({
	request: vi.fn(),
	localBuild: vi.fn(),
	findDeployment: vi.fn(),
	token: vi.fn(),
	renew: vi.fn(),
	cacheGet: vi.fn(),
	cacheSet: vi.fn(),
}));
vi.mock("@meetploy/cache", () => ({
	redisClient: { get: cacheGet, set: cacheSet, del: vi.fn() },
}));
vi.mock("@meetploy/db", () => ({
	db: { query: { deployment: { findFirst: findDeployment } } },
	getGitHubAppInstallationToken: token,
	renewLock: renew,
}));
vi.mock("../lock-manager.js", () => ({ runningDeployments: new Map() }));
vi.mock("@/services/build-project.js", () => ({ buildProject: localBuild }));
vi.mock("@/utils/add-log-entry.js", () => ({ addLogEntry: vi.fn() }));
vi.mock("@/utils/exec-stream.js", () => ({ killActiveProcess: vi.fn() }));
vi.mock("@meetploy/tools/sandbox-control", async (original) => ({
	...(await original<typeof SandboxControl>()),
	requestSandbox: request,
}));
vi.mock("node:fs/promises", async (original) => ({
	...(await original<typeof FileSystem>()),
	readFile: vi.fn().mockResolvedValue("agent bundle"),
}));
const actualReadFile = (
	await vi.importActual<typeof FileSystem>("node:fs/promises")
).readFile;
const build = () =>
	executeBuild(
		"repo",
		"deployment",
		"a".repeat(40),
		{},
		"static",
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		"project",
	);
beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("BUILD_EXECUTOR", "sandbox");
	vi.stubEnv("BUILD_EXECUTOR_ORGANIZATIONS", "");
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "synthetic-control-token");
	findDeployment.mockResolvedValue({
		branch: "preview",
		commitSha: "a".repeat(40),
		project: {
			organizationId: "org",
			repository: { cloneUrl: "https://github.com/fixture/repo.git" },
		},
	});
	token.mockResolvedValue("synthetic-readonly-token");
	renew.mockResolvedValue(true);
	runningDeployments.set("deployment", {
		deploymentId: "deployment",
		lockKey: "deployment",
		lockOwner: "attempt",
		buildLockKey: "branch",
		buildLockOwner: "attempt",
	});
	request.mockImplementation((_id: string, action: string) => {
		const data =
			action === "exec"
				? { stdout: "" }
				: action === "processes/start"
					? { id: "proc" }
					: action === "processes/peek"
						? { process: null }
						: {};
		return Promise.resolve(Response.json(data));
	});
});
afterEach(() => {
	runningDeployments.clear();
	vi.unstubAllEnvs();
});
test("rejects missing repository credentials without falling back locally", async () => {
	token.mockResolvedValue(null);
	await expect(build()).rejects.toThrow("repository-scoped");
	expect(localBuild).not.toHaveBeenCalled();
	expect(request).not.toHaveBeenCalled();
});
test("does not launch after the deployment deadline has elapsed", async () => {
	findDeployment.mockResolvedValue({
		...(await findDeployment()),
		startedAt: new Date(0),
	});
	await expect(build()).rejects.toThrow("Deployment timed out");
	expect(request).not.toHaveBeenCalled();
	expect(localBuild).not.toHaveBeenCalled();
});
test("fails a vanished process and archives the attempt without relaunching", async () => {
	await expect(build()).rejects.toThrow("disappeared");
	expect(
		request.mock.calls.filter(([, action]) => action === "launch"),
	).toHaveLength(1);
	expect(
		request.mock.calls.filter(([, action]) => action === "stop"),
	).toHaveLength(2);
	expect(localBuild).not.toHaveBeenCalled();
});
// Regression: starting the agent takes the sandbox service several sequential
// provider round trips, each with its own 30s deadline. A 30s budget for the
// whole start aborted fresh builds ("The operation was aborted due to
// timeout") while the agent still started in the sandbox.
test("gives the agent start a budget covering the sandbox's start sequence", async () => {
	await expect(build()).rejects.toThrow("disappeared");
	const starts = request.mock.calls.filter(
		([, action]) => action === "processes/start",
	);
	expect(starts).toHaveLength(1);
	expect(starts[0]?.[3]).toMatchObject({
		timeoutMs: PROCESS_START_TIMEOUT_MS,
	});
	expect(PROCESS_START_TIMEOUT_MS).toBeGreaterThanOrEqual(4 * 30_000);
});
test("never retries starting the agent after it timed out", async () => {
	const implementation = request.getMockImplementation()!;
	request.mockImplementation((...args) =>
		args[1] === "processes/start"
			? Promise.reject(
					new DOMException(
						"The operation was aborted due to timeout",
						"TimeoutError",
					),
				)
			: implementation(...args),
	);
	await expect(build()).rejects.toThrow("aborted due to timeout");
	expect(
		request.mock.calls.filter(([, action]) => action === "processes/start"),
	).toHaveLength(1);
});
test("destroys an attempt when archival fails", async () => {
	const implementation = request.getMockImplementation()!;
	let stops = 0;
	request.mockImplementation((...args) => {
		if (args[1] === "stop" && ++stops === 2) {
			return Promise.reject(new Error("archive failed"));
		}
		return implementation(...args);
	});
	await expect(build()).rejects.toThrow("disappeared");
	expect(request.mock.calls.at(-1)?.[1]).toBe("destroy");
});
test("does not clean up a sandbox after another attempt takes ownership", async () => {
	renew.mockResolvedValue(false);
	await expect(build()).rejects.toThrow("ownership lost");
	expect(request).not.toHaveBeenCalled();
});
test("cancellation waits for archival and does not reuse an ambiguous launch", async () => {
	let entered!: () => void;
	const launching = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const implementation = request.getMockImplementation()!;
	request.mockImplementation((...args) => {
		if (args[1] === "launch") {
			entered();
			const signal = (args[3] as { signal: AbortSignal }).signal;
			return new Promise((_resolve, reject) =>
				signal.addEventListener("abort", () => reject(new Error("aborted")), {
					once: true,
				}),
			);
		}
		return implementation(...args);
	});
	const result = expect(build()).rejects.toThrow("aborted");
	await launching;
	await cancelBuild("deployment");
	await result;
	expect(request.mock.calls.at(-1)?.[1]).toBe("stop");
	expect(localBuild).not.toHaveBeenCalled();
});
test("only retries recognized capacity failures before starting customer code", async () => {
	const implementation = request.getMockImplementation()!;
	let launches = 0;
	request.mockImplementation((...args) => {
		if (args[1] === "launch" && ++launches === 1) {
			return Promise.reject(
				new SandboxControlError(503, "capacity", "Unavailable"),
			);
		}
		return implementation(...args);
	});
	await expect(build()).rejects.toThrow("disappeared");
	expect(launches).toBe(2);
	expect(
		request.mock.calls.filter(([, action]) => action === "processes/start"),
	).toHaveLength(1);
});

test("rides out a provider outage on stop without dropping the branch cache", async () => {
	const implementation = request.getMockImplementation()!;
	let stops = 0;
	request.mockImplementation((...args) => {
		if (args[1] === "stop" && ++stops === 1) {
			return Promise.reject(
				new SandboxControlError(503, "unavailable", "Unavailable"),
			);
		}
		return implementation(...args);
	});
	await expect(build()).rejects.toThrow("disappeared");
	expect(request.mock.calls.slice(0, 2).map(([, action]) => action)).toEqual([
		"stop",
		"stop",
	]);
	expect(
		request.mock.calls.filter(([, action]) => action === "launch"),
	).toHaveLength(1);
});

test("classifies only provider outages as transient", () => {
	expect(
		isTransientSandboxError(
			new SandboxControlError(503, "unavailable", "Unavailable"),
		),
	).toBe(true);
	expect(isTransientSandboxError(new TypeError("fetch failed"))).toBe(true);
	expect(
		isTransientSandboxError(
			new SandboxControlError(500, undefined, "Sandbox stop failed"),
		),
	).toBe(false);
	expect(isTransientSandboxError(new Error("archive failed"))).toBe(false);
});

test("retries idempotent reads through a control-plane restart", () => {
	const refused = new TypeError("fetch failed", {
		cause: Object.assign(new Error("connect ECONNREFUSED"), {
			code: "ECONNREFUSED",
		}),
	});
	const reset = Object.assign(new Error("read ECONNRESET"), {
		code: "ECONNRESET",
	});
	const timeout = new DOMException("timed out", "TimeoutError");
	const serverError = new SandboxControlError(500, undefined, "failed");
	for (const error of [refused, reset, new TypeError("terminated")]) {
		expect(isTransientSandboxError(error)).toBe(true);
	}
	expect(isTransientSandboxError(new TransferStalledError(1000))).toBe(true);
	expect(isTransientSandboxError(serverError)).toBe(false);
	expect(isTransientSandboxError(timeout)).toBe(false);
	expect(isTransientSandboxError(serverError, { idempotentRead: true })).toBe(
		true,
	);
	expect(isTransientSandboxError(timeout, { idempotentRead: true })).toBe(true);
	expect(
		isTransientSandboxError(new SandboxControlError(400, undefined, "bad"), {
			idempotentRead: true,
		}),
	).toBe(false);
});

describe("finished builds", () => {
	let dir: string;
	let pack: Buffer;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "sandbox-artifact-"));
		const checkout = join(dir, "checkout");
		await mkdir(join(checkout, "output"), { recursive: true });
		await writeFile(join(checkout, "output", "index.html"), "<h1>ok</h1>");
		await writeFile(
			join(checkout, "result.json"),
			JSON.stringify({ version: 1, outputDir: "output", ployConfig: null }),
		);
		await packArtifact(
			join(dir, "result.pack"),
			{
				"result.json": join(checkout, "result.json"),
				output: join(checkout, "output"),
			},
			checkout,
		);
		pack = await actualReadFile(join(dir, "result.pack"));
		vi.stubEnv("BUILD_DIR", join(dir, "builds"));
		vi.mocked(readFile).mockImplementation(((path: string) =>
			String(path).endsWith("result.json")
				? actualReadFile(path, "utf8")
				: Promise.resolve("agent bundle")) as typeof readFile);
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	function sandbox(download: (attempt: number) => Response) {
		const implementation = request.getMockImplementation()!;
		let downloads = 0;
		let peeks = 0;
		request.mockImplementation((...args) => {
			switch (args[1]) {
				case "processes/peek": {
					// The control plane restarts during the first status check.
					if (++peeks === 1) {
						return Promise.reject(
							new SandboxControlError(500, undefined, "failed"),
						);
					}
					return Promise.resolve(
						Response.json({ process: { status: "completed", exitCode: 0 } }),
					);
				}
				case "processes/logs":
					return Promise.resolve(Response.json({ chunk: "", nextOffset: 0 }));
				case "files/download":
					return Promise.resolve(download(++downloads));
				default:
					return implementation(...args);
			}
		});
		return () => downloads;
	}

	const body = (bytes: Uint8Array, end: "close" | "error" | "hang") =>
		new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes);
					if (end === "close") {
						controller.close();
					} else if (end === "error") {
						controller.error(new TypeError("terminated"));
					}
				},
			}),
		);

	test("restarts a download cut off by a control-plane restart", async () => {
		const downloads = sandbox((attempt) =>
			attempt === 1
				? body(pack.subarray(0, pack.length - 5), "error")
				: body(pack, "close"),
		);
		const result = await build();
		expect(result.success).toBe(true);
		expect(
			await actualReadFile(join(result.outputDir, "index.html"), "utf8"),
		).toBe("<h1>ok</h1>");
		expect(downloads()).toBe(2);
		expect(request.mock.calls.at(-1)?.[1]).toBe("stop");
	}, 15_000);

	test("abandons a stalled download instead of waiting for the deployment timeout", async () => {
		vi.stubEnv("BUILD_ARTIFACT_STALL_MS", "100");
		const downloads = sandbox((attempt) =>
			attempt === 1 ? body(pack.subarray(0, 10), "hang") : body(pack, "close"),
		);
		const result = await build();
		expect(result.success).toBe(true);
		expect(downloads()).toBe(2);
		expect(
			vi.mocked(addLogEntry).mock.calls.map(([, , message]) => message),
		).toContain(
			"Build output transfer interrupted (Build output transfer stalled (no data for 0s)); retrying...",
		);
	}, 15_000);
});

test("starts the agent only after the lazy home mount is swapped out", async () => {
	await expect(build()).rejects.toThrow();
	const start = request.mock.calls.find(
		([, action]) => action === "processes/start",
	);
	expect((start?.[2] as { command: string }).command).toBe(AGENT_COMMAND);
	expect(AGENT_COMMAND).toMatch(
		/while grep -qs " \$PWD fuse" \/proc\/mounts.*; cd "\$PWD" && node build-agent\.cjs job\.json$/,
	);
	expect(
		vi.mocked(addLogEntry).mock.calls.map(([, , message]) => message),
	).toEqual(
		expect.arrayContaining([
			"Preparing build environment...",
			expect.stringMatching(/^Build environment started in \d+s$/),
		]),
	);
});

test("reports the lazy filesystem wait as agent log lines", async () => {
	const dir = await mkdtemp(join(tmpdir(), "agent-command-"));
	try {
		const bin = join(dir, "bin");
		await mkdir(bin);
		// Fake grep: the work directory is a FUSE mount for the first two checks.
		await writeFile(
			join(bin, "grep"),
			`#!/bin/sh\nn=$(cat "${dir}/count" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/count"; [ "$n" -lt 2 ]\n`,
			{ mode: 0o755 },
		);
		await writeFile(
			join(dir, "build-agent.cjs"),
			'process.stdout.write(JSON.stringify({ type: "log", level: "info", message: "agent" }) + "\\n")',
		);
		const { stdout } = await promisify(execFile)("sh", ["-c", AGENT_COMMAND], {
			cwd: dir,
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PWD: dir },
			timeout: 10_000,
		});
		const lines = stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(lines.map((line) => logSchema.parse(line).message)).toEqual([
			"Waiting for the build environment files to finish loading...",
			expect.stringMatching(/^Build environment files loaded in \d+s$/),
			"agent",
		]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("reports progress while large build environments keep loading", async () => {
	const dir = await mkdtemp(join(tmpdir(), "agent-command-"));
	try {
		const bin = join(dir, "bin");
		await mkdir(bin);
		// Fake grep: still a FUSE mount for the first two checks. Fake date: each
		// call advances 40s. Fake sleep: instant.
		await writeFile(
			join(bin, "grep"),
			`#!/bin/sh\nn=$(cat "${dir}/g" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/g"; [ "$n" -lt 2 ]\n`,
			{ mode: 0o755 },
		);
		await writeFile(
			join(bin, "date"),
			`#!/bin/sh\nn=$(cat "${dir}/d" 2>/dev/null || echo 0); echo $((n + 40)) > "${dir}/d"; echo $n\n`,
			{ mode: 0o755 },
		);
		await writeFile(join(bin, "sleep"), "#!/bin/sh\n", { mode: 0o755 });
		await writeFile(join(dir, "build-agent.cjs"), "");
		const { stdout } = await promisify(execFile)("sh", ["-c", AGENT_COMMAND], {
			cwd: dir,
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PWD: dir },
			timeout: 10_000,
		});
		const messages = stdout
			.trim()
			.split("\n")
			.map((line) => logSchema.parse(JSON.parse(line)).message);
		expect(messages).toEqual([
			"Waiting for the build environment files to finish loading...",
			"Still loading build environment files (60s)...",
			"Build environment files loaded in 120s",
		]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test.each([
	["succeeds", "", "0"],
	["fails", "process.exitCode = 3;", "3"],
])(
	"agent command %s inside the process wrapper and reports its exit code",
	async (_name, extra, exit) => {
		const dir = await mkdtemp(join(tmpdir(), "agent-command-"));
		try {
			await writeFile(
				join(dir, "build-agent.cjs"),
				`process.stdout.write(JSON.stringify(process.argv.slice(2)));${extra}`,
			);
			// Mirrors the sandbox process wrapper, which writes the exit code
			// after the command block returns.
			const wrapper = `{\n${AGENT_COMMAND}\n} > log 2>&1\necho $? > exit\n`;
			await promisify(execFile)("sh", ["-c", wrapper], {
				cwd: dir,
				env: { ...process.env, PWD: dir },
				timeout: 10_000,
			});
			expect(JSON.parse(readFileSync(join(dir, "log"), "utf8"))).toEqual([
				"job.json",
			]);
			expect(readFileSync(join(dir, "exit"), "utf8").trim()).toBe(exit);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
);

test.each([
	"not json",
	JSON.stringify({ type: "log", level: "info", message: "x".repeat(16385) }),
])("rejects malformed or oversized agent logs", async (line) => {
	const implementation = request.getMockImplementation()!;
	request.mockImplementation((...args) => {
		if (args[1] === "processes/peek") {
			return Promise.resolve(
				Response.json({ process: { status: "completed", exitCode: 0 } }),
			);
		}
		if (args[1] === "processes/logs") {
			const bytes = Buffer.from(line + "\n");
			return Promise.resolve(
				Response.json({
					chunk: bytes.toString("base64"),
					nextOffset: bytes.length,
				}),
			);
		}
		return implementation(...args);
	});
	await expect(build()).rejects.toThrow();
	expect(request.mock.calls.at(-1)?.[1]).toBe("stop");
	expect(
		request.mock.calls.some(([, action]) => action === "files/download"),
	).toBe(false);
});

test("uses trusted cache metadata and recreates branches with a changed profile", async () => {
	await expect(build()).rejects.toThrow("disappeared");
	const fingerprint = cacheSet.mock.calls[0][1] as string;
	expect(
		request.mock.calls.filter(([, action]) => action === "destroy"),
	).toHaveLength(1);
	request.mockClear();
	cacheGet.mockResolvedValue(fingerprint);
	await expect(build()).rejects.toThrow("disappeared");
	expect(request.mock.calls.some(([, action]) => action === "destroy")).toBe(
		false,
	);
	request.mockClear();
	vi.stubEnv("BUILD_SANDBOX_IMAGE", "new-build-image:pin");
	await expect(build()).rejects.toThrow("disappeared");
	expect(
		request.mock.calls.filter(([, action]) => action === "destroy"),
	).toHaveLength(1);
});
