import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { DEPLOYMENT_TIMEOUT_MINUTES } from "@/services/deployment-timeout.js";
import { runningDeployments } from "@/services/lock-manager.js";
import { addLogEntry } from "@/utils/add-log-entry.js";

import { SandboxControlError } from "@meetploy/tools/sandbox-control";

import {
	AGENT_COMMAND,
	cancelBuild,
	disposeBuildArtifacts,
	executeBuild,
	isTransientSandboxError,
} from "./sandbox.js";

import type * as Artifact from "@/agent/artifact.js";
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
	readFile: vi.fn((path: unknown) =>
		Promise.resolve(
			String(path).endsWith("result.json")
				? JSON.stringify({ version: 1, outputDir: "output", ployConfig: null })
				: "agent bundle",
		),
	),
	stat: vi.fn(() => Promise.resolve({ size: 64 })),
}));
vi.mock("@/agent/artifact.js", async (original) => ({
	...(await original<typeof Artifact>()),
	unpackArtifact: vi.fn(() => Promise.resolve()),
}));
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

const actions = () => request.mock.calls.map(([, action]) => action as string);

/** Lets the agent finish successfully and serves its (empty) artifact. */
function succeedBuild() {
	const implementation = request.getMockImplementation()!;
	request.mockImplementation((...args) => {
		if (args[1] === "processes/peek") {
			return Promise.resolve(
				Response.json({ process: { status: "completed", exitCode: 0 } }),
			);
		}
		if (args[1] === "processes/logs") {
			return Promise.resolve(Response.json({ chunk: "", nextOffset: 0 }));
		}
		if (args[1] === "files/download") {
			return Promise.resolve(new Response("pack"));
		}
		return implementation(...args);
	});
}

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

test("keeps a successfully built sandbox running for the next push", async () => {
	vi.stubEnv("BUILD_DIR", await mkdtemp(join(tmpdir(), "sandbox-build-")));
	succeedBuild();
	await expect(build()).resolves.toMatchObject({ success: true });
	await disposeBuildArtifacts("deployment");
	expect(actions().at(-1)).toBe("build/release");
	expect(actions().filter((action) => action === "stop")).toHaveLength(1);
});

test("stops a successful build's sandbox when reuse is disabled", async () => {
	vi.stubEnv("BUILD_DIR", await mkdtemp(join(tmpdir(), "sandbox-build-")));
	vi.stubEnv("BUILD_SANDBOX_IDLE_SECONDS", "0");
	succeedBuild();
	await expect(build()).resolves.toMatchObject({ success: true });
	await disposeBuildArtifacts("deployment");
	expect(actions()).not.toContain("build/release");
	expect(actions().at(-1)).toBe("stop");
	expect(
		request.mock.calls.find(([, action]) => action === "launch")?.[2],
	).toMatchObject({ launch: { keepAlive: true } });
});

test("falls back to stopping when the sandbox can't be kept running", async () => {
	vi.stubEnv("BUILD_DIR", await mkdtemp(join(tmpdir(), "sandbox-build-")));
	succeedBuild();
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
