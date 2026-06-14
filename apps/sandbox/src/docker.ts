/**
 * Thin wrappers around the `docker` CLI. We shell out (like apps/builder) rather
 * than adding a Docker SDK dependency. Each sandbox maps to one long-lived
 * container plus a named volume that survives stop/resume.
 */
import { spawn } from "node:child_process";

export const SANDBOX_WORKDIR = "/sandbox";

export interface DockerExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

interface RunDockerOptions {
	/** Written to the child's stdin, then closed. */
	stdin?: string;
}

function runDocker(
	args: string[],
	options: RunDockerOptions = {},
): Promise<DockerExecResult> {
	return new Promise((resolve, reject) => {
		const child = spawn("docker", args, { stdio: "pipe" });
		let stdout = "";
		let stderr = "";

		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("error", reject);
		child.on("close", (code) => {
			resolve({ stdout, stderr, exitCode: code ?? -1 });
		});

		if (options.stdin !== undefined) {
			child.stdin.write(options.stdin);
		}
		child.stdin.end();
	});
}

/** Spawn `docker exec` and return the live child process for streaming. */
export function spawnDockerExec(
	containerId: string,
	command: string,
	opts: { cwd?: string; env?: Record<string, string> } = {},
) {
	const args = ["exec"];
	if (opts.cwd) {
		args.push("-w", opts.cwd);
	}
	for (const [key, value] of Object.entries(opts.env ?? {})) {
		args.push("-e", `${key}=${value}`);
	}
	args.push(containerId, "sh", "-c", command);
	return spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
}

export async function dockerAvailable(): Promise<boolean> {
	try {
		const result = await runDocker(["version", "--format", "{{.Server.Version}}"]);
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

export interface RunContainerOptions {
	name: string;
	image: string;
	volumeName: string;
	env: Record<string, string>;
	labels?: Record<string, string>;
}

/** Create + start a detached, idle container. Returns the container id. */
export async function runContainer(
	opts: RunContainerOptions,
): Promise<string> {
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

export async function startContainer(containerId: string): Promise<void> {
	const result = await runDocker(["start", containerId]);
	if (result.exitCode !== 0) {
		throw new Error(`docker start failed: ${result.stderr}`);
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
	opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<DockerExecResult> {
	const args = ["exec"];
	if (opts.cwd) {
		args.push("-w", opts.cwd);
	}
	for (const [key, value] of Object.entries(opts.env ?? {})) {
		args.push("-e", `${key}=${value}`);
	}
	args.push(containerId, "sh", "-c", command);
	return runDocker(args);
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
