import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { packArtifact } from "@/agent/artifact.js";
import { DEPLOYMENT_TIMEOUT_MINUTES } from "@/services/deployment-timeout.js";
import { runningDeployments } from "@/services/lock-manager.js";
import { addLogEntry } from "@/utils/add-log-entry.js";

import { redisClient } from "@meetploy/cache";
import { logger } from "@meetploy/logger";
import {
	createSandboxRoutes,
	SandboxCreationRefusedError,
	SandboxManager,
	SandboxStartTimeoutError,
	type SandboxRecord,
	type SandboxRuntime,
} from "@meetploy/sandbox-core";
import { SandboxControlError } from "@meetploy/tools/sandbox-control";

import {
	AGENT_COMMAND,
	BuildProcessFailedError,
	BuildRuntimeLostError,
	cancelBuild,
	disposeBuildArtifacts,
	executeBuild,
	isPlatformInterruption,
	isTransientSandboxError,
	PROCESS_START_TIMEOUT_MS,
	REPLACEMENT_LIMIT,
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
	cacheSet.mockResolvedValue("OK");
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
test.each([
	["", true],
	["false", false],
])(
	"tells the build agent the builder's BUILD_COMPACT_WORKER=%s",
	async (value, compactWorkers) => {
		vi.stubEnv("BUILD_COMPACT_WORKER", value);
		await expect(build()).rejects.toThrow("disappeared");
		const job = request.mock.calls
			.map(([, , body]) => body as { path?: string; content: string })
			.find((body) => body?.path === "job.json");
		expect(JSON.parse(job!.content)).toMatchObject({ compactWorkers });
	},
);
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

test.each([
	["capacity", 1],
	["unavailable", 0],
])(
	"while %s delays the launch, the build log says %i time(s) that it waits for a machine",
	async (code, lines) => {
		const implementation = request.getMockImplementation()!;
		let launches = 0;
		request.mockImplementation((...args) =>
			args[1] === "launch" && ++launches <= 2
				? Promise.reject(new SandboxControlError(503, code, "Unavailable"))
				: implementation(...args),
		);
		await expect(build()).rejects.toThrow("disappeared");
		expect(launches).toBe(3);
		expect(
			vi
				.mocked(addLogEntry)
				.mock.calls.filter(
					([, , message]) => message === "Waiting for a free build machine.",
				),
		).toHaveLength(lines);
	},
	15_000,
);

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

const actions = () => request.mock.calls.map(([, action]) => action as string);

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

	test("validates returned bindings against the effective project kind when the sandbox omits kind", async () => {
		sandbox(() => body(pack, "close"));
		vi.mocked(readFile).mockImplementation(((path: string) =>
			Promise.resolve(
				String(path).endsWith("result.json")
					? JSON.stringify({
							version: 1,
							outputDir: "output",
							ployConfig: { db: { DATA: "data" } },
						})
					: "agent bundle",
			)) as typeof readFile);
		await expect(build()).rejects.toThrow(/kind: static.*db/);
	}, 15_000);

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
		expect(request.mock.calls.at(-1)?.[1]).toBe("build/release");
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

	test("keeps a successfully built sandbox running for the next push", async () => {
		sandbox(() => body(pack, "close"));
		await expect(build()).resolves.toMatchObject({ success: true });
		await disposeBuildArtifacts("deployment");
		expect(actions().at(-1)).toBe("build/release");
		expect(actions().filter((action) => action === "stop")).toHaveLength(1);
	}, 15_000);

	test("stops a successful build's sandbox when reuse is disabled", async () => {
		vi.stubEnv("BUILD_SANDBOX_IDLE_SECONDS", "0");
		sandbox(() => body(pack, "close"));
		await expect(build()).resolves.toMatchObject({ success: true });
		await disposeBuildArtifacts("deployment");
		expect(actions()).not.toContain("build/release");
		expect(actions().at(-1)).toBe("stop");
		expect(
			request.mock.calls.find(([, action]) => action === "launch")?.[2],
		).toMatchObject({ launch: { keepAlive: true } });
	}, 15_000);

	test("falls back to stopping when the sandbox can't be kept running", async () => {
		sandbox(() => body(pack, "close"));
		const implementation = request.getMockImplementation()!;
		request.mockImplementation((...args) =>
			args[1] === "build/release"
				? Promise.reject(
						new SandboxControlError(500, undefined, "release failed"),
					)
				: implementation(...args),
		);
		await expect(build()).resolves.toMatchObject({ success: true });
		await disposeBuildArtifacts("deployment");
		expect(actions().slice(-2)).toEqual(["build/release", "stop"]);
	}, 15_000);
});

test("starts the agent right away and reports the environment start", async () => {
	await expect(build()).rejects.toThrow();
	const start = request.mock.calls.find(
		([, action]) => action === "processes/start",
	);
	expect((start?.[2] as { command: string }).command).toBe(AGENT_COMMAND);
	expect(AGENT_COMMAND).toBe("node build-agent.cjs job.json");
	expect(
		vi.mocked(addLogEntry).mock.calls.map(([, , message]) => message),
	).toEqual(
		expect.arrayContaining([
			"Preparing build environment...",
			expect.stringMatching(/^Build environment started in \d+s$/),
		]),
	);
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
	const fingerprint = cacheSet.mock.calls.find(([key]) =>
		String(key).startsWith("build-profile:"),
	)?.[1] as string;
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

/** The branch profile hash as computed before build sandboxes were reused. */
const legacyFingerprint = () =>
	createHash("sha256")
		.update(
			JSON.stringify({
				repositoryId: "repo",
				cloneUrl: "https://github.com/fixture/repo.git",
				launch: {
					keepAlive: true,
					image: "ghcr.io/meetploy/ploy-build-runtime:latest",
					template: "ploy-build",
					ttlSeconds: DEPLOYMENT_TIMEOUT_MINUTES * 60 + 600,
					resources: { memoryMb: 8192, cpus: 2, pids: 512 },
				},
			}),
		)
		.digest("hex");

/** Redis with a matching branch cache, launched `launchedAgoMs` ago. */
function cachedBranch(launchedAgoMs: number) {
	cacheGet.mockImplementation((key: string) =>
		Promise.resolve(
			key.startsWith("build-launched:")
				? String(Date.now() - launchedAgoMs)
				: legacyFingerprint(),
		),
	);
}

test("keeps existing branch caches valid when only lifecycle settings change", async () => {
	await expect(build()).rejects.toThrow("disappeared");
	const fingerprint = cacheSet.mock.calls.find(([key]) =>
		String(key).startsWith("build-profile:"),
	)?.[1];
	expect(fingerprint).toBe(legacyFingerprint());
	const launch = request.mock.calls.find(([, action]) => action === "launch");
	expect(launch?.[2]).toMatchObject({
		launch: {
			keepAlive: false,
			sleepAfterS: 600,
			ttlSeconds: DEPLOYMENT_TIMEOUT_MINUTES * 60 + 600 + 3600,
		},
	});
});

test("records the launch time used to bound reuse", async () => {
	await expect(build()).rejects.toThrow("disappeared");
	const launched = cacheSet.mock.calls.find(([key]) =>
		String(key).startsWith("build-launched:"),
	);
	expect(Number(launched?.[1])).toBeGreaterThan(Date.now() - 60_000);
	expect(launched?.slice(2)).toEqual([
		"EX",
		DEPLOYMENT_TIMEOUT_MINUTES * 60 + 600 + 3600,
	]);
});

test("reuses the branch's running sandbox instead of stopping and resuming it", async () => {
	cachedBranch(5 * 60_000);
	const implementation = request.getMockImplementation()!;
	request.mockImplementation((...args) =>
		args[1] === "build/reuse"
			? Promise.resolve(Response.json({ reused: true }))
			: implementation(...args),
	);
	await expect(build()).rejects.toThrow("disappeared");
	expect(actions().slice(0, 2)).toEqual(["build/reuse", "files/write"]);
	expect(actions()).not.toContain("launch");
	expect(request.mock.calls[0][2]).toMatchObject({
		launch: { keepAlive: false, sleepAfterS: 600 },
	});
	expect(
		vi.mocked(addLogEntry).mock.calls.map(([, , message]) => message),
	).toContainEqual(
		expect.stringMatching(
			/^Reused this branch's running build environment in \d+s$/,
		),
	);
});

test.each([
	["the sandbox is no longer running", { reused: false }],
	["reuse fails", new SandboxControlError(500, undefined, "reuse failed")],
])("stops and resumes as before when %s", async (_name, outcome) => {
	cachedBranch(5 * 60_000);
	const implementation = request.getMockImplementation()!;
	request.mockImplementation((...args) =>
		args[1] === "build/reuse"
			? outcome instanceof Error
				? Promise.reject(outcome)
				: Promise.resolve(Response.json(outcome))
			: implementation(...args),
	);
	await expect(build()).rejects.toThrow("disappeared");
	expect(actions().slice(0, 3)).toEqual(["build/reuse", "stop", "launch"]);
	expect(actions()).not.toContain("destroy");
});

test.each([
	["launched outside the reuse window", 61 * 60_000, undefined],
	["reuse is disabled", 60_000, "0"],
])("does not try to reuse a sandbox %s", async (_name, launchedAgoMs, idle) => {
	if (idle) {
		vi.stubEnv("BUILD_SANDBOX_IDLE_SECONDS", idle);
	}
	cachedBranch(launchedAgoMs);
	await expect(build()).rejects.toThrow("disappeared");
	expect(actions()).not.toContain("build/reuse");
	expect(actions().slice(0, 2)).toEqual(["stop", "launch"]);
});

test("treats a lost build runtime or unreachable sandbox as a platform interruption", async () => {
	await expect(build()).rejects.toBeInstanceOf(BuildRuntimeLostError);
	expect(isPlatformInterruption(new BuildRuntimeLostError())).toBe(true);
	expect(
		isPlatformInterruption(
			new SandboxControlError(503, "unavailable", "Unavailable"),
		),
	).toBe(true);
	expect(isPlatformInterruption(new TypeError("fetch failed"))).toBe(true);
	expect(isPlatformInterruption(new Error("Build process failed"))).toBe(false);
	expect(
		isPlatformInterruption(
			new SandboxControlError(429, "start_limit", "limit reached"),
		),
	).toBe(false);
});

/** Gives the fixture organization a build machine override. */
async function sizeOrganization(buildMachineType: string | null) {
	const deployment = await findDeployment();
	findDeployment.mockResolvedValue({
		...deployment,
		project: {
			...deployment.project,
			organization: { id: "org", buildMachineType },
		},
	});
}

test("launches the platform default size explicitly without an override", async () => {
	await expect(build()).rejects.toThrow("disappeared");
	const launch = request.mock.calls.find(([, action]) => action === "launch");
	expect(launch?.[2]).toMatchObject({
		launch: {
			machineType: "default",
			resources: { memoryMb: 8192, cpus: 2, pids: 512 },
		},
	});
});

test("sizes the build sandbox from the organization and keeps its branch cache", async () => {
	await sizeOrganization("xlarge");
	cachedBranch(61 * 60_000);
	await expect(build()).rejects.toThrow("disappeared");
	expect(actions()).not.toContain("destroy");
	const launch = request.mock.calls.find(([, action]) => action === "launch");
	expect(launch?.[2]).toMatchObject({
		launch: {
			machineType: "xlarge",
			resources: { memoryMb: 32768, cpus: 16, pids: 512 },
		},
	});
	const launched = cacheSet.mock.calls.find(([key]) =>
		String(key).startsWith("build-launched:"),
	);
	expect(String(launched?.[1])).toMatch(/^\d+\|xlarge$/);
	expect(
		vi.mocked(addLogEntry).mock.calls.map(([, , message]) => message),
	).toContain(
		"Build machine: Extra large (16 vCPU, 32 GB RAM), set in organization settings",
	);
});

test("does not reuse a running sandbox launched at another size", async () => {
	await sizeOrganization("large");
	cachedBranch(5 * 60_000);
	await expect(build()).rejects.toThrow("disappeared");
	expect(actions()).not.toContain("build/reuse");
	expect(actions().slice(0, 2)).toEqual(["stop", "launch"]);
});

test("reuses a running sandbox launched at the same size", async () => {
	await sizeOrganization("large");
	cacheGet.mockImplementation((key: string) =>
		Promise.resolve(
			key.startsWith("build-launched:")
				? `${String(Date.now() - 5 * 60_000)}|large`
				: legacyFingerprint(),
		),
	);
	const implementation = request.getMockImplementation()!;
	request.mockImplementation((...args) =>
		args[1] === "build/reuse"
			? Promise.resolve(Response.json({ reused: true }))
			: implementation(...args),
	);
	await expect(build()).rejects.toThrow("disappeared");
	expect(actions()).not.toContain("launch");
	expect(actions()[0]).toBe("build/reuse");
});

describe("build failures in a cached environment", () => {
	/** The agent exits with `exitCodes[n]` on its n-th start, else vanishes. */
	function agentExits(...exitCodes: number[]) {
		const implementation = request.getMockImplementation()!;
		let starts = 0;
		request.mockImplementation((...args) => {
			if (args[1] === "processes/start") {
				starts++;
			}
			if (args[1] === "processes/peek") {
				const exitCode = exitCodes[starts - 1];
				return Promise.resolve(
					Response.json({
						process:
							exitCode === undefined ? null : { status: "completed", exitCode },
					}),
				);
			}
			if (args[1] === "processes/logs") {
				return Promise.resolve(Response.json({ chunk: "", nextOffset: 0 }));
			}
			return implementation(...args);
		});
	}
	const messages = () =>
		vi.mocked(addLogEntry).mock.calls.map(([, , message]) => message);

	test("retries once in a fresh environment after a cached build fails", async () => {
		cachedBranch(61 * 60_000);
		agentExits(1);
		await expect(build()).rejects.toBeInstanceOf(BuildRuntimeLostError);
		expect(actions()).toEqual([
			"stop",
			"launch",
			"files/write",
			"files/write",
			"processes/start",
			"processes/peek",
			"processes/logs",
			"stop",
			"destroy",
			"launch",
			"files/write",
			"files/write",
			"processes/start",
			"processes/peek",
			"stop",
		]);
		expect(messages()).toEqual(
			expect.arrayContaining([
				"Resuming this branch's cached build environment...",
				"The build failed in this branch's cached build environment; retrying once in a fresh build environment in case the cache is broken...",
				"Creating a fresh build environment...",
			]),
		);
		const jobs = request.mock.calls
			.filter(
				([, action, body]) =>
					action === "files/write" &&
					(body as { path: string }).path === "job.json",
			)
			.map(([, , body]) => JSON.parse((body as { content: string }).content));
		expect(jobs).toHaveLength(2);
		expect(jobs[1]).toEqual(jobs[0]);
		expect(jobs[1].gitToken).toBe("synthetic-readonly-token");
	});

	test("retries a failed build in a reused running environment", async () => {
		cachedBranch(5 * 60_000);
		agentExits(1);
		const implementation = request.getMockImplementation()!;
		request.mockImplementation((...args) =>
			args[1] === "build/reuse"
				? Promise.resolve(Response.json({ reused: true }))
				: implementation(...args),
		);
		await expect(build()).rejects.toBeInstanceOf(BuildRuntimeLostError);
		expect(actions().filter((action) => action === "destroy")).toHaveLength(1);
		expect(
			actions().filter((action) => action === "processes/start"),
		).toHaveLength(2);
	});

	test("fails without retrying when the fresh environment fails too", async () => {
		cachedBranch(61 * 60_000);
		agentExits(1, 1);
		await expect(build()).rejects.toBeInstanceOf(BuildProcessFailedError);
		expect(
			actions().filter((action) => action === "processes/start"),
		).toHaveLength(2);
	});

	test("does not retry a build that failed in a fresh environment", async () => {
		agentExits(1);
		await expect(build()).rejects.toBeInstanceOf(BuildProcessFailedError);
		expect(
			actions().filter((action) => action === "processes/start"),
		).toHaveLength(1);
		expect(messages()).not.toContain("Creating a fresh build environment...");
	});

	test("does not retry a platform interruption in a cached environment", async () => {
		cachedBranch(61 * 60_000);
		await expect(build()).rejects.toBeInstanceOf(BuildRuntimeLostError);
		expect(
			actions().filter((action) => action === "processes/start"),
		).toHaveLength(1);
	});
});

// Regression (25 Dec 2026): Boat needed over 120s to resume two branches' cached
// machines. Every automatic retry resumed the same machine again, so eight
// builds in a row failed with "Sandbox launch failed".
describe("a cached environment that does not start in time", () => {
	const startTimeout = () =>
		new SandboxControlError(500, "start_timeout", "Sandbox launch failed");
	/** Rejects the n-th launch with `errors[n]`, later ones succeed. */
	function launchFails(...errors: Error[]) {
		const implementation = request.getMockImplementation()!;
		request.mockImplementation((...args) => {
			const error = args[1] === "launch" ? errors.shift() : undefined;
			return error ? Promise.reject(error) : implementation(...args);
		});
	}

	test.each([
		["the sandbox service reports the timeout", startTimeout()],
		[
			"the launch call itself times out",
			new DOMException("The operation was aborted", "TimeoutError"),
		],
	])("is replaced by a fresh one when %s", async (_case, error) => {
		cachedBranch(61 * 60_000);
		launchFails(error);
		await expect(build()).rejects.toBeInstanceOf(BuildRuntimeLostError);
		expect(actions().slice(0, 5)).toEqual([
			"stop",
			"launch",
			"destroy",
			"launch",
			"files/write",
		]);
		expect(redisClient.del).toHaveBeenCalledWith(
			expect.stringMatching(/^build-profile:/),
		);
		expect(addLogEntry).toHaveBeenCalledWith(
			"deployment",
			"warning",
			"This branch's cached build environment did not start in time; creating a fresh build environment...",
		);
	});

	test("gives up when the fresh one does not start either", async () => {
		cachedBranch(61 * 60_000);
		launchFails(startTimeout(), startTimeout());
		await expect(build()).rejects.toMatchObject({ code: "start_timeout" });
		expect(actions().filter((action) => action === "launch")).toHaveLength(2);
		expect(actions().filter((action) => action === "destroy")).toHaveLength(1);
	});

	test("keeps the cache when the start failed for another reason", async () => {
		cachedBranch(61 * 60_000);
		launchFails(new SandboxControlError(500, undefined, "failed"));
		await expect(build()).rejects.toMatchObject({ status: 500 });
		expect(actions()).not.toContain("destroy");
		expect(redisClient.del).not.toHaveBeenCalled();
	});

	test("does not delete the machine after losing the branch", async () => {
		cachedBranch(61 * 60_000);
		launchFails(startTimeout());
		renew.mockResolvedValueOnce(true).mockResolvedValue(false);
		await expect(build()).rejects.toThrow("ownership lost");
		expect(actions()).toEqual(["stop", "launch"]);
	});

	test("reports the start failure when the machine can't be deleted", async () => {
		cachedBranch(61 * 60_000);
		launchFails(startTimeout());
		const implementation = request.getMockImplementation()!;
		request.mockImplementation((...args) =>
			args[1] === "destroy"
				? Promise.reject(new Error("delete failed"))
				: implementation(...args),
		);
		await expect(build()).rejects.toMatchObject({ code: "start_timeout" });
		expect(actions().filter((action) => action === "launch")).toHaveLength(1);
		expect(redisClient.del).not.toHaveBeenCalled();
	});
});

/** Redis with working get, set (including NX) and del. */
function statefulRedis() {
	const values = new Map<string, string>();
	cacheGet.mockImplementation((key: string) =>
		Promise.resolve(values.get(key) ?? null),
	);
	cacheSet.mockImplementation(
		(key: string, value: string, ...options: unknown[]) => {
			if (options.includes("NX") && values.has(key)) {
				return Promise.resolve(null);
			}
			values.set(key, value);
			return Promise.resolve("OK");
		},
	);
	vi.mocked(redisClient.del).mockImplementation(((key: string) =>
		Promise.resolve(Number(values.delete(key)))) as never);
	return values;
}

describe("replacements across branches", () => {
	test("stop at the shared limit, keeping the cache and failing as before", async () => {
		const values = statefulRedis();
		const deployment = await findDeployment();
		const implementation = request.getMockImplementation()!;
		let late = true;
		request.mockImplementation((...args) => {
			if (args[1] === "launch" && late) {
				late = false;
				return Promise.reject(
					new SandboxControlError(500, "start_timeout", "late"),
				);
			}
			return implementation(...args);
		});
		const warn = vi.spyOn(logger, "warn");
		const buildLate = async (branch: string) => {
			findDeployment.mockResolvedValue({ ...deployment, branch });
			for (const key of values.keys()) {
				if (key.startsWith("build-profile:")) {
					values.delete(key);
				}
			}
			late = false;
			await expect(build()).rejects.toBeInstanceOf(BuildRuntimeLostError);
			for (const key of values.keys()) {
				if (key.startsWith("build-launched:")) {
					values.delete(key);
				}
			}
			request.mockClear();
			late = true;
			return await build().catch((error: unknown) => error);
		};
		for (let n = 0; n < REPLACEMENT_LIMIT; n++) {
			await expect(buildLate(`branch-${String(n)}`)).resolves.toBeInstanceOf(
				BuildRuntimeLostError,
			);
			expect(actions()).toContain("destroy");
		}
		await expect(buildLate("one-too-many")).resolves.toMatchObject({
			code: "start_timeout",
		});
		expect(actions()).not.toContain("destroy");
		expect(
			[...values.keys()].filter((key) => key.startsWith("build-profile:")),
		).toHaveLength(1);
		expect(warn).toHaveBeenCalledWith(
			"Cached build sandbox did not start in time; replacement limit reached, keeping it",
			expect.objectContaining({ limit: 3, windowSeconds: 600 }),
		);
		expect(cacheSet).toHaveBeenCalledWith(
			"build-replacement:0",
			"deployment",
			"EX",
			600,
			"NX",
		);
	});
});

// Regression: when Boat also left the creation of the fresh machine
// unanswered, every later build of the branch failed on deleting it first.
describe("the next build after a replacement, with the real manager", () => {
	type Start = "ok" | "late" | "unanswered" | "refused";
	/** Connects the builder to the real sandbox routes and manager. */
	async function realManager(...starts: Start[]) {
		statefulRedis();
		const machines = new Map<string, string>();
		let row: SandboxRecord | null = null;
		const runtime: SandboxRuntime = {
			name: "fake",
			workdir: "/",
			procDir: "/proc-dir",
			secretEnvFile: "/secret.env",
			isAvailable: () => Promise.resolve(true),
			launch: async (spec) => {
				const start = starts.shift() ?? "ok";
				if (start === "late") {
					throw new SandboxStartTimeoutError("late");
				}
				if (spec.previousHandle && !spec.creationPending) {
					return spec.previousHandle;
				}
				const key = await spec.reserveCreation!("a".repeat(64));
				if (start === "refused") {
					throw new SandboxCreationRefusedError("HTTP 429");
				}
				const handle =
					machines.get(key) ?? `machine-${String(machines.size + 1)}`;
				machines.set(key, handle);
				if (start === "unanswered") {
					throw new Error("no answer");
				}
				await spec.onAllocated!(handle);
				return handle;
			},
			state: () => Promise.resolve("exited"),
			startedAt: () => Promise.resolve(null),
			exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
			execStream: () => {
				throw new Error("unused");
			},
			execDetached: () => Promise.resolve(),
			writeFile: () => Promise.resolve(),
			stop: () => Promise.resolve(),
			destroy: () => Promise.resolve(),
			abandonCreation: vi.fn(() => Promise.resolve()),
		};
		const routes = createSandboxRoutes(
			new SandboxManager({
				runtime,
				store: {
					find: () => Promise.resolve(row),
					create: (_scope, init) => {
						row = {
							...init,
							id: "record",
							externalId: "branch",
							containerId: null,
							status: "provisioning",
							lastActiveAt: new Date(),
						};
						return Promise.resolve(row);
					},
					update: (_id, patch) => {
						row = { ...row!, ...patch };
						return Promise.resolve(row);
					},
					touch: () => Promise.resolve(),
				},
				prepareLaunch: () => Promise.resolve({ env: {} }),
			}),
		);
		const { requestSandbox } = await vi.importActual<typeof SandboxControl>(
			"@meetploy/tools/sandbox-control",
		);
		const fake = request.getMockImplementation()!;
		request.mockImplementation((...args) => {
			const [id, action, body, options] = args as Parameters<
				typeof requestSandbox
			>;
			return ["stop", "destroy", "launch"].includes(action)
				? requestSandbox(id, action, body, {
						...options,
						transport: async (url, init) =>
							await routes.request(
								new URL(url).pathname.replace("/v1/sandboxes", ""),
								init,
							),
					})
				: fake(...args);
		});
		return { machines, row: () => row!, runtime };
	}

	test.each([
		["is still open", "unanswered", false],
		["is still open and the cache is cleared", "unanswered", true],
		["was refused", "refused", false],
	] as const)(
		"works when the creation %s",
		async (_case, failure, clearCache) => {
			const f = await realManager("ok", "late", failure);
			await expect(build()).rejects.toBeInstanceOf(BuildRuntimeLostError);
			await expect(build()).rejects.toMatchObject({ status: 500 });
			findDeployment.mockResolvedValue({
				...(await findDeployment()),
				clearCache,
			});
			await expect(build()).rejects.toBeInstanceOf(BuildRuntimeLostError);
			expect(f.row().containerId).toBe("machine-2");
			expect(f.machines.size).toBe(2);
		},
	);

	test("works when the creation can no longer be repeated", async () => {
		const f = await realManager("ok", "late", "unanswered");
		await expect(build()).rejects.toBeInstanceOf(BuildRuntimeLostError);
		await expect(build()).rejects.toMatchObject({ status: 500 });
		f.row().creationAttempt!.createdAt -= 11 * 60_000;
		await expect(build()).rejects.toBeInstanceOf(BuildRuntimeLostError);
		expect(f.runtime.abandonCreation).toHaveBeenCalledOnce();
		expect(f.row().containerId).toBe("machine-3");
	});
});
