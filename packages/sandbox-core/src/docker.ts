/**
 * Thin wrappers around the `docker` CLI. We shell out (like apps/builder) rather
 * than adding a Docker SDK dependency. Each sandbox maps to one long-lived
 * container plus a named volume that survives stop/resume.
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import {
	HARDENED_SANDBOX_PIDS_LIMIT,
	sandboxCapabilities,
} from "@meetploy/shared";

import { redactCredentials } from "./log.js";
import { SandboxOutputBuffer } from "./output.js";

import type { SandboxInspectionState } from "./runtime.js";
import type { SandboxCapabilityProfile } from "@meetploy/shared";

export const SANDBOX_WORKDIR = "/sandbox";

/**
 * Where background-process bookkeeping lives inside the container (pgid, exit
 * code, captured logs, the run script). Kept off the mounted volume: a process
 * cannot outlive its container, so its metadata need not survive suspend/resume.
 */
export const SANDBOX_PROC_DIR = "/var/run/ploy-proc";

/** Exit code reported for a docker command killed by its deadline. */
const DOCKER_TIMEOUT_EXIT_CODE = 124;

export interface DockerExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	truncated?: boolean;
}

export type ExecStream = "stdout" | "stderr";

interface RunDockerOptions {
	/** Written to the child's stdin, then closed. */
	stdin?: string;
	/** Called with each output chunk as it arrives (for live logging). */
	onOutput?: (chunk: string, stream: ExecStream) => void;
	/** Kill the process and return exit code 124 after this many ms. */
	timeoutMs?: number;
}

function runDocker(
	args: string[],
	options: RunDockerOptions = {},
): Promise<DockerExecResult> {
	return new Promise((resolve, reject) => {
		const child = spawn("docker", args, { stdio: "pipe" });
		const stdout = new SandboxOutputBuffer();
		const stderr = new SandboxOutputBuffer();
		let timedOut = false;

		const timer =
			options.timeoutMs && options.timeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						child.kill("SIGKILL");
					}, options.timeoutMs)
				: undefined;

		child.stdout.on("data", (chunk: Buffer) => {
			const accepted = stdout.append(chunk.toString());
			if (accepted) {
				options.onOutput?.(accepted, "stdout");
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			const accepted = stderr.append(chunk.toString());
			if (accepted) {
				options.onOutput?.(accepted, "stderr");
			}
		});
		child.on("error", (error) => {
			if (timer) {
				clearTimeout(timer);
			}
			reject(error);
		});
		child.on("close", (code) => {
			if (timer) {
				clearTimeout(timer);
			}
			resolve({
				stdout: stdout.toString(),
				stderr: timedOut
					? `${stderr.toString()}\n[sandbox] command timed out after ${String(options.timeoutMs)}ms`
					: stderr.toString(),
				truncated: stdout.truncated || stderr.truncated,
				exitCode: timedOut ? DOCKER_TIMEOUT_EXIT_CODE : (code ?? -1),
			});
		});

		if (options.stdin !== undefined) {
			child.stdin.write(options.stdin);
		}
		child.stdin.end();
	});
}

/**
 * Start a process inside the container in detached mode (`docker exec -d`) and
 * return once the daemon has accepted it. The process keeps running in the
 * container after this resolves — used to launch background processes.
 */
export async function execDetached(
	containerId: string,
	command: string,
	opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<void> {
	const args = ["exec", "-d"];
	if (opts.cwd) {
		args.push("-w", opts.cwd);
	}
	for (const [key, value] of Object.entries(opts.env ?? {})) {
		args.push("-e", `${key}=${value}`);
	}
	args.push(containerId, "sh", "-c", command);
	const result = await runDocker(args);
	if (result.exitCode !== 0) {
		throw new Error(`docker exec -d failed: ${result.stderr}`);
	}
}

/** Spawn `docker exec` and return the live child process for streaming. */
export function spawnDockerExec(
	containerId: string,
	command: string,
	opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {},
) {
	const args = ["exec"];
	if (opts.cwd) {
		args.push("-w", opts.cwd);
	}
	for (const [key, value] of Object.entries(opts.env ?? {})) {
		args.push("-e", `${key}=${value}`);
	}
	args.push(containerId, ...containerShell(command, opts.timeoutMs));
	return spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Kills the command if it outlives its deadline when the image has no
 * `timeout`: a watcher walks /proc and SIGKILLs the command's whole process
 * tree. Needs nothing beyond sh and procfs. `$0` is the deadline in seconds,
 * `$1` the command.
 */
export const TIMEOUT_FALLBACK = [
	'kt() { for _f in /proc/[0-9]*/status; do _c=${_f#/proc/}; _c=${_c%/status}; while read -r _k _v; do if [ "$_k" = PPid: ]; then [ "$_v" = "$1" ] && kt "$_c"; break; fi; done < "$_f" 2>/dev/null; done; kill -9 "$1" 2>/dev/null; }',
	'sh -c "$1" &',
	"p=$!",
	'( sleep "$0"; kt "$p" ) &',
	"w=$!",
	'wait "$p"',
	"rc=$?",
	'kt "$w"',
	'exit "$rc"',
].join("\n");

/**
 * argv that runs `command` in the container's shell. Killing the local
 * `docker exec` client on timeout does not stop the process inside the
 * container, so with a timeout the command is also killed in-container a
 * second after the caller's own deadline: via the image's `timeout` when it
 * has one, otherwise via TIMEOUT_FALLBACK. The command is passed as a
 * positional argument, so it needs no extra quoting.
 */
export function containerShell(command: string, timeoutMs?: number): string[] {
	if (!timeoutMs || timeoutMs <= 0) {
		return ["sh", "-c", command];
	}
	const seconds = String(Math.ceil(timeoutMs / 1000) + 1);
	return [
		"sh",
		"-c",
		`if command -v timeout >/dev/null 2>&1; then exec timeout -s KILL "$0" sh -c "$1"; fi\n${TIMEOUT_FALLBACK}`,
		seconds,
		command,
	];
}

export async function dockerAvailable(timeoutMs?: number): Promise<boolean> {
	try {
		const result = await runDocker(
			["version", "--format", "{{.Server.Version}}"],
			{ timeoutMs },
		);
		return result.exitCode === 0;
	} catch {
		return false;
	}
}

export async function volumeExists(name: string): Promise<boolean> {
	const result = await runDocker(["volume", "inspect", name]);
	return result.exitCode === 0;
}

export async function createVolume(name: string): Promise<void> {
	if (await volumeExists(name)) {
		return;
	}
	const result = await runDocker(["volume", "create", name]);
	if (result.exitCode !== 0) {
		throw new Error(`docker volume create failed: ${result.stderr}`);
	}
}

export async function removeVolume(name: string): Promise<void> {
	await runDocker(["volume", "rm", "-f", name]);
}

/** Returns "running" | "exited" | "missing". */
export async function containerState(
	containerId: string,
): Promise<"running" | "exited" | "missing"> {
	const result = await runDocker([
		"inspect",
		"-f",
		"{{.State.Running}}",
		containerId,
	]);
	if (result.exitCode !== 0) {
		return "missing";
	}
	return result.stdout.trim() === "true" ? "running" : "exited";
}

/** Default memory bound (MiB) for hardened sandboxes created without `resources`. */
export const HARDENED_SANDBOX_MEMORY_MB = 4096;
/** Default CPU bound for hardened sandboxes created without `resources`. */
export const HARDENED_SANDBOX_CPUS = 2;

export interface RunContainerOptions {
	resources?: { memoryMb: number; cpus: number; pids: number };
	name: string;
	image: string;
	volumeName: string;
	env: Record<string, string>;
	labels?: Record<string, string>;
	/** Attach to this network instead of the default bridge. */
	network?: string;
	/** Drop all capabilities + no-new-privileges + pids limit. */
	harden?: boolean;
	capabilityProfile?: SandboxCapabilityProfile;
}

/** Create + start a detached, idle container. Returns the container id. */
export async function runContainer(opts: RunContainerOptions): Promise<string> {
	const capabilities = sandboxCapabilities(opts.capabilityProfile);
	// Granted capabilities are only ever added on top of the hardened baseline.
	if (capabilities.length && !opts.harden) {
		throw new Error(
			"Task supervisor capabilities require hardened sandbox execution",
		);
	}
	const args = [
		"run",
		"-d",
		"--name",
		opts.name,
		"-v",
		`${opts.volumeName}:${SANDBOX_WORKDIR}`,
		"-w",
		SANDBOX_WORKDIR,
	];
	if (opts.network) {
		args.push("--network", opts.network);
	}
	if (opts.harden) {
		args.push(
			"--cap-drop",
			"ALL",
			"--security-opt",
			"no-new-privileges",
			"--pids-limit",
			String(opts.resources?.pids ?? HARDENED_SANDBOX_PIDS_LIMIT),
			// RLIMIT_NPROC is counted per kernel UID across every container on the
			// host, so a daemon-inherited finite value is a cross-tenant budget. The
			// per-container pids cgroup above is the process bound instead.
			"--ulimit",
			"nproc=-1:-1",
		);
	}
	for (const capability of capabilities) {
		args.push("--cap-add", capability);
	}
	// Hardened sandboxes are never unbounded: callers without explicit resources
	// get the default memory and CPU limits.
	const resources =
		opts.resources ??
		(opts.harden
			? {
					memoryMb: HARDENED_SANDBOX_MEMORY_MB,
					cpus: HARDENED_SANDBOX_CPUS,
				}
			: undefined);
	if (resources) {
		args.push(
			"--memory",
			`${String(resources.memoryMb)}m`,
			"--cpus",
			String(resources.cpus),
		);
		if (opts.harden) {
			// Equal swap limit: a hardened sandbox cannot spill past its memory bound.
			args.push("--memory-swap", `${String(resources.memoryMb)}m`);
		}
	}
	for (const [key, value] of Object.entries(opts.env)) {
		args.push("-e", `${key}=${value}`);
	}
	for (const [key, value] of Object.entries(opts.labels ?? {})) {
		args.push("--label", `${key}=${value}`);
	}
	// Keep the container alive so we can exec into it on demand.
	args.push(opts.image, "sleep", "infinity");

	const result = await runDocker(args);
	if (result.exitCode !== 0) {
		throw new Error(`docker run failed: ${result.stderr}`);
	}
	return result.stdout.trim();
}

export async function networkExists(name: string): Promise<boolean> {
	const result = await runDocker(["network", "inspect", name]);
	return result.exitCode === 0;
}

export async function createInternalNetwork(name: string): Promise<void> {
	if (await networkExists(name)) {
		return;
	}
	// internal = no gateway to the outside world (the only egress is the proxy).
	// We do NOT disable ICC: the egress proxy lives on this network too, and
	// enable_icc=false would block the sandbox->proxy hop (so all egress would
	// fail). Cross-tenant isolation comes from using a separate network per
	// project, not from ICC.
	const result = await runDocker(["network", "create", "--internal", name]);
	if (result.exitCode !== 0 && !(await networkExists(name))) {
		throw new Error(`docker network create failed: ${result.stderr}`);
	}
}

export async function connectNetwork(
	network: string,
	container: string,
): Promise<void> {
	// Idempotent: ignore "already exists" errors.
	await runDocker(["network", "connect", network, container]);
}

export async function getContainerIpOnNetwork(
	container: string,
	network: string,
): Promise<string | null> {
	const result = await runDocker([
		"inspect",
		"-f",
		`{{ with (index .NetworkSettings.Networks "${network}") }}{{ .IPAddress }}{{ end }}`,
		container,
	]);
	if (result.exitCode !== 0) {
		return null;
	}
	const ip = result.stdout.trim();
	return ip.length > 0 ? ip : null;
}

export async function imageExists(image: string): Promise<boolean> {
	const inspect = await runDocker(["image", "inspect", image]);
	return inspect.exitCode === 0;
}

/** When the local image was built/pulled, or null if it doesn't exist. */
export async function imageCreatedAt(image: string): Promise<Date | null> {
	const result = await runDocker([
		"image",
		"inspect",
		"-f",
		"{{.Created}}",
		image,
	]);
	if (result.exitCode !== 0) {
		return null;
	}
	const date = new Date(result.stdout.trim());
	return Number.isNaN(date.getTime()) ? null : date;
}

/** When a container was last started, or null if it's missing. */
export async function containerStartedAt(
	containerId: string,
): Promise<Date | null> {
	const result = await runDocker([
		"inspect",
		"-f",
		"{{.State.StartedAt}}",
		containerId,
	]);
	if (result.exitCode !== 0) {
		return null;
	}
	const date = new Date(result.stdout.trim());
	return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * A tag is "mutable" — and thus worth re-pulling to pick up changes — when it
 * is `:latest` or has no explicit tag (Docker defaults it to `:latest`). A
 * pinned tag (`:1.2.3`) or digest (`@sha256:…`) is treated as immutable.
 */
export function isMutableTag(image: string): boolean {
	if (image.includes("@")) {
		return false;
	}
	const lastSlash = image.lastIndexOf("/");
	const namePart = lastSlash === -1 ? image : image.slice(lastSlash + 1);
	const colon = namePart.lastIndexOf(":");
	if (colon === -1) {
		return true;
	}
	return namePart.slice(colon + 1) === "latest";
}

/** Pull an image (refreshing it if already present). Returns whether it succeeded. */
export async function pullImage(image: string): Promise<boolean> {
	const pull = await runDocker(["pull", image]);
	return pull.exitCode === 0;
}

export async function ensureImage(image: string): Promise<void> {
	if (await imageExists(image)) {
		return;
	}
	const pull = await runDocker(["pull", image]);
	if (pull.exitCode !== 0) {
		throw new Error(`docker pull ${image} failed: ${pull.stderr}`);
	}
}

/** Build an image from a Dockerfile. Streams nothing; waits for completion. */
export async function buildImage(opts: {
	dockerfile: string;
	context: string;
	tag: string;
}): Promise<void> {
	const result = await runDocker([
		"build",
		"-f",
		opts.dockerfile,
		"-t",
		opts.tag,
		opts.context,
	]);
	if (result.exitCode !== 0) {
		throw new Error(`docker build ${opts.tag} failed: ${result.stderr}`);
	}
}

export interface EgressProxyOptions {
	name: string;
	port: number;
	/** How long to wait until the proxy is ready, in ms. */
	readyTimeoutMs?: number;
}

export interface RunEgressProxyOptions extends EgressProxyOptions {
	image: string;
	network: string;
	scriptHostPath: string;
	allow?: string;
	aiUrl?: string;
}

const PROXY_READY_TIMEOUT_MS = 15_000;
const PROXY_READY_POLL_MS = 50;
const PROXY_LOG_LINES = 20;
const PROXY_NOT_READY_EXIT_CODE = 3;
/** Docker's answers when the container is being or was removed. */
const CONTAINER_REMOVED = /is marked for removal|no such (container|object)/i;

/**
 * Runs inside the proxy container, so it needs no port on the host. Ready means
 * a default route, and an accepted connection on the container's own address
 * rather than on loopback, because sandboxes use the former.
 */
const PROXY_READY_CHECK = `
const notReady = (reason) => {
	console.log(reason);
	process.exit(${String(PROXY_NOT_READY_EXIT_CODE)});
};
const routes = require("node:fs").readFileSync("/proc/net/route", "utf8");
if (!/^\\S+\\t00000000\\t/m.test(routes)) notReady("no default route");
const own = Object.values(require("node:os").networkInterfaces())
	.flat()
	.find((entry) => entry.family === "IPv4" && !entry.internal);
if (!own) notReady("no network address");
const socket = require("node:net").connect(Number(process.argv[1]), own.address);
socket.setTimeout(1000, () => notReady("connection timed out"));
socket.on("error", (error) => notReady(error.message));
socket.on("connect", () => process.exit(0));
`;

/**
 * Wait until the proxy accepts connections and has a route to the internet.
 * Otherwise throw, and remove the container so that the next start begins
 * clean. A container that was there before and still runs is only removed when
 * the check itself said "not ready": other sandboxes may depend on it.
 *
 * Resolves to false if Docker does not know the container and there is time
 * left: it was removed, or another caller is still creating it. The time counts
 * from `startedAt`.
 */
async function waitForEgressProxy(
	containerId: string,
	opts: EgressProxyOptions,
	created: boolean,
	startedAt = Date.now(),
): Promise<boolean> {
	const deadline = startedAt + (opts.readyTimeoutMs ?? PROXY_READY_TIMEOUT_MS);
	let reason = "";
	let remove = created;
	do {
		const check = await runDocker(
			["exec", containerId, "node", "-e", PROXY_READY_CHECK, String(opts.port)],
			{ timeoutMs: Math.max(1000, deadline - Date.now()) },
		);
		if (check.exitCode === 0) {
			return true;
		}
		if (check.exitCode === PROXY_NOT_READY_EXIT_CODE) {
			reason = check.stdout.trim();
			remove = true;
		} else if (check.exitCode !== DOCKER_TIMEOUT_EXIT_CODE || !reason) {
			// A check cut off by the deadline must not hide an earlier answer.
			reason = check.stderr.trim() || check.stdout.trim();
			const state = await inspectContainerState(containerId);
			if (state === "missing") {
				if (Date.now() < deadline) {
					return false;
				}
				break;
			}
			remove = created || state === "stopped" || state === "transitioning";
		}
		await sleep(PROXY_READY_POLL_MS);
	} while (Date.now() < deadline);

	const waitedMs = Date.now() - startedAt;
	const logs = await runDocker(
		["logs", "--tail", String(PROXY_LOG_LINES), containerId],
		{ timeoutMs: 5000 },
	);
	if (remove) {
		await removeContainer(containerId);
	}
	const output = redactCredentials(`${logs.stdout}${logs.stderr}`).trim();
	throw new Error(
		`Egress proxy ${opts.name} is not ready after ${String(waitedMs)} ms: ${reason}\nLast log lines:\n${output || "(none)"}`,
	);
}

/**
 * Use a proxy container that exists already: start it if it is stopped, then
 * wait until it is ready. Resolves to false if the container is gone, so that
 * the caller creates a new one.
 */
export async function resumeEgressProxy(
	opts: EgressProxyOptions,
): Promise<boolean> {
	const found = await runDocker([
		"inspect",
		"-f",
		"{{.Id}} {{.State.Running}}",
		opts.name,
	]);
	if (found.exitCode !== 0) {
		if (CONTAINER_REMOVED.test(found.stderr)) {
			return false;
		}
		throw new Error(`egress proxy inspect failed: ${found.stderr}`);
	}
	const [id, running] = found.stdout.trim().split(" ");
	if (running !== "true") {
		const started = await runDocker(["start", id]);
		if (started.exitCode !== 0) {
			await removeContainer(id);
			if (CONTAINER_REMOVED.test(started.stderr)) {
				return false;
			}
			throw new Error(`egress proxy start failed: ${started.stderr}`);
		}
	}
	return await waitForEgressProxy(id, opts, false);
}

/**
 * Launch the filtering egress proxy: attached to the internal sandbox network
 * (so sandboxes can reach it) and the default bridge (so it has internet).
 * Returns the container id once the proxy is ready. If another caller created
 * the container first, waits for that one instead. If the container disappears
 * meanwhile, creates a new one, all within the same time limit.
 */
export async function runEgressProxy(
	opts: RunEgressProxyOptions,
): Promise<string> {
	await ensureImage(opts.image);
	const args = [
		"run",
		"-d",
		"--name",
		opts.name,
		"--restart",
		"unless-stopped",
		"--network",
		opts.network,
		"--add-host",
		"host.docker.internal:host-gateway",
		"-v",
		`${opts.scriptHostPath}:/egress-proxy.cjs:ro`,
		"-e",
		`PORT=${String(opts.port)}`,
	];
	if (opts.allow) {
		args.push("-e", `SANDBOX_EGRESS_ALLOW=${opts.allow}`);
	}
	if (opts.aiUrl) {
		args.push("-e", `SANDBOX_AI_URL=${opts.aiUrl}`);
	}
	args.push(opts.image, "node", "/egress-proxy.cjs");

	let startedAt: number | undefined;
	for (;;) {
		const result = await runDocker(args);
		startedAt ??= Date.now();
		// Docker reserves the name before it knows the container, so this id may
		// belong to a container that nobody can find yet.
		const existing = /is already in use by container "([0-9a-f]+)"/.exec(
			result.stderr,
		)?.[1];
		// Docker also prints the id of a container it created but could not start.
		const id = existing ?? result.stdout.trim();
		if (result.exitCode === 0) {
			// Give the proxy internet access via the default bridge.
			await connectNetwork("bridge", id);
		} else if (!existing && !(id && CONTAINER_REMOVED.test(result.stderr))) {
			if (id) {
				await removeContainer(id);
			}
			throw new Error(`egress proxy run failed: ${result.stderr}`);
		}
		if (await waitForEgressProxy(id, opts, !existing, startedAt)) {
			return id;
		}
		await sleep(PROXY_READY_POLL_MS);
	}
}

export async function stopContainer(containerId: string): Promise<void> {
	await runDocker(["stop", containerId]);
}

export async function removeContainer(containerId: string): Promise<void> {
	await runDocker(["rm", "-f", containerId]);
}

export async function execInContainer(
	containerId: string,
	command: string,
	opts: {
		cwd?: string;
		env?: Record<string, string>;
		onOutput?: (chunk: string, stream: ExecStream) => void;
		timeoutMs?: number;
	} = {},
): Promise<DockerExecResult> {
	const args = ["exec"];
	if (opts.cwd) {
		args.push("-w", opts.cwd);
	}
	for (const [key, value] of Object.entries(opts.env ?? {})) {
		args.push("-e", `${key}=${value}`);
	}
	args.push(containerId, ...containerShell(command, opts.timeoutMs));
	return await runDocker(args, {
		onOutput: opts.onOutput,
		timeoutMs: opts.timeoutMs,
	});
}

/** Write a file inside the container by piping content to `cat`. */
export async function writeFileInContainer(
	containerId: string,
	path: string,
	content: string,
): Promise<void> {
	const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
	if (dir) {
		await execInContainer(containerId, `mkdir -p ${shellQuote(dir)}`);
	}
	const result = await runDocker(
		["exec", "-i", containerId, "sh", "-c", `cat > ${shellQuote(path)}`],
		{ stdin: content },
	);
	if (result.exitCode !== 0) {
		throw new Error(`writeFile failed: ${result.stderr}`);
	}
}

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}
/** Inspect lifecycle evidence without turning every daemon error into a missing container. */
export async function inspectContainerState(
	containerId: string,
): Promise<SandboxInspectionState> {
	try {
		const result = await runDocker(
			[
				"inspect",
				"--type",
				"container",
				"--format",
				"{{json .State}}",
				"--",
				containerId,
			],
			{ timeoutMs: 5000 },
		);
		if (result.truncated) {
			return "unknown";
		}
		if (result.exitCode !== 0) {
			const message = result.stderr.trim();
			return message === `Error: No such object: ${containerId}` ||
				message ===
					`Error response from daemon: No such container: ${containerId}`
				? "missing"
				: "unknown";
		}
		const state = JSON.parse(result.stdout) as {
			Status?: unknown;
			Running?: unknown;
			Paused?: unknown;
			Restarting?: unknown;
			Dead?: unknown;
		} | null;
		if (!state || typeof state !== "object") {
			return "unknown";
		}
		if (
			state.Paused === true ||
			state.Restarting === true ||
			["created", "paused", "restarting", "removing"].includes(
				String(state.Status),
			)
		) {
			return "transitioning";
		}
		if (state.Dead === true) {
			return "unknown";
		}
		if (
			state.Status === "running" &&
			state.Running === true &&
			state.Paused === false &&
			state.Restarting === false &&
			state.Dead === false
		) {
			return "running";
		}
		if (
			state.Status === "exited" &&
			state.Running === false &&
			state.Paused === false &&
			state.Restarting === false &&
			state.Dead === false
		) {
			return "stopped";
		}
		return "unknown";
	} catch {
		return "unknown";
	}
}
