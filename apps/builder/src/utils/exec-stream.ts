import { spawn } from "child_process";
import { StringDecoder } from "node:string_decoder";
import { constants } from "os";

import { addLogEntry } from "@/utils/add-log-entry.js";

import { logger } from "@meetploy/logger";
import { redactUrlCredentials } from "@meetploy/shared";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

import type { ChildProcess } from "child_process";

let getIsShuttingDown = () => false;
export function setShutdownProbe(probe: () => boolean): void {
	getIsShuttingDown = probe;
}

// Git outputs many informational messages to stderr that are not actual errors
// These patterns match git stderr messages that should be logged as INFO
const gitInfoPatterns = [
	// git fetch messages
	/^From https?:\/\//,
	/^From git@/,
	/^\s*[a-f0-9]+\.\.[a-f0-9]+\s+\S+\s*->\s*\S+/, // e.g. "f431fab..dcbac64 main -> origin/main"
	/^\s*\* \[new branch\]/,
	/^\s*\* \[new tag\]/,
	/^\s*\+ [a-f0-9]+\.\.\.[a-f0-9]+/, // force update
	// git checkout messages
	/^Previous HEAD position was/,
	/^HEAD is now at/,
	/^Switched to branch/,
	/^Switched to a new branch/,
	/^Already on/,
	/^Your branch is up to date/,
	/^Your branch is ahead of/,
	/^Your branch is behind/,
	// git checkout detached HEAD advice
	/^Note: switching to/,
	/^You are in 'detached HEAD' state/,
	/^changes and commit them/,
	/^state without impacting any branches/,
	/^If you want to create a new branch/,
	/^do so \(now or later\)/,
	/^\s*git switch -c/,
	/^Or undo this operation/,
	/^\s*git switch -$/,
	/^Turn off this advice/,
	// git clone/fetch progress
	/^Cloning into/,
	/^Updating files:/,
	/^remote: Counting objects:/,
	/^remote: Compressing objects:/,
	/^Receiving objects:/,
	/^Resolving deltas:/,
	/^Unpacking objects:/,
];

// Patterns for stderr messages that should be logged as INFO (non-git commands)
const stderrInfoPatterns = [
	// Next.js build skip message (expected when using --skipNextBuild)
	/^WARN Skipping Next\.js build/,
];

// Patterns for stderr messages that should be logged as WARNING (non-git commands)
const stderrWarningPatterns = [
	// Node.js deprecation warnings (e.g. punycode DEP0040)
	/^\(node:\d+\)\s+\[DEP\d+\]\s+DeprecationWarning:/,
	/^DeprecationWarning:/,
	/^\(Use `node --trace-deprecation .*` to show where the warning was created\)$/,
];

const inheritedEnvironmentKeys = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"http_proxy",
	"https_proxy",
	"NO_PROXY",
	"no_proxy",
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TMPDIR",
	"TEMP",
	"TMP",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"CI",
	"TERM",
	"NO_COLOR",
	"FORCE_COLOR",
	"ASDF_DIR",
	"ASDF_DATA_DIR",
	"COREPACK_HOME",
	"PNPM_HOME",
	"npm_config_store_dir",
] as const;

export function getChildEnvironment(
	env?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const inheritedEnvironment = Object.fromEntries(
		inheritedEnvironmentKeys.flatMap((key) => {
			const value = process.env[key];
			return value === undefined ? [] : [[key, value]];
		}),
	);

	return { ...inheritedEnvironment, ...env };
}

function getStderrLogLevel(
	message: string,
	commandName?: string,
): BuildLogLevel {
	// Check general patterns that apply to any command
	for (const pattern of stderrInfoPatterns) {
		if (pattern.test(message)) {
			return BuildLogLevel.INFO;
		}
	}

	for (const pattern of stderrWarningPatterns) {
		if (pattern.test(message)) {
			return BuildLogLevel.WARNING;
		}
	}

	// Apply git-specific patterns to git commands
	if (commandName?.startsWith("git ")) {
		for (const pattern of gitInfoPatterns) {
			if (pattern.test(message)) {
				return BuildLogLevel.INFO;
			}
		}
	}

	return BuildLogLevel.ERROR;
}

export interface ExecStreamOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	deploymentId?: string;
	command?: string;
}

export interface ExecStreamResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	isShutdown?: boolean;
}

const activeProcesses = new Map<string, ChildProcess>();

/** Shell convention for a process killed by a signal: 128 + signal number. */
export function exitCodeFor(
	code: number | null,
	signal: NodeJS.Signals | null,
): number {
	if (code !== null) {
		return code;
	}
	return signal ? 128 + (constants.signals[signal] ?? 0) : 0;
}

/** Longest partial line held back while waiting for its newline. */
const MAX_PENDING_LINE_CHARS = 65536;

/**
 * Re-chunks a child's output stream on line boundaries. Pipe chunks split
 * lines (and multi-byte characters) at arbitrary points; logging each chunk's
 * fragments separately turned one line into several entries, interleaved
 * with the other stream's output, and let credentials spanning a chunk
 * boundary escape redaction.
 */
function createLineReader(onText: (text: string) => void): {
	write: (data: Buffer) => void;
	end: () => void;
} {
	const decoder = new StringDecoder("utf8");
	let pending = "";
	return {
		write(data) {
			pending += decoder.write(data);
			const complete = pending.lastIndexOf("\n") + 1;
			if (complete > 0) {
				onText(pending.slice(0, complete));
				pending = pending.slice(complete);
			}
			if (pending.length > MAX_PENDING_LINE_CHARS) {
				onText(pending);
				pending = "";
			}
		},
		end() {
			pending += decoder.end();
			if (pending) {
				onText(pending);
				pending = "";
			}
		},
	};
}

/**
 * Explain a failed step that ran out of memory. The kernel OOM killer only
 * leaves "killed with SIGKILL"/exit 137 behind, and a V8 heap limit only a
 * stack dump, neither of which says what to change.
 */
export function describeMemoryFailure(
	exitCode: number,
	output: string,
): string | undefined {
	if (/JavaScript heap out of memory/.test(output)) {
		return "Node.js ran out of heap memory. Raise the limit with the NODE_OPTIONS environment variable, e.g. NODE_OPTIONS=--max-old-space-size=6144.";
	}
	if (
		exitCode === 137 ||
		/killed with SIGKILL|signal: SIGKILL|exited \(137\)|^Killed$/m.test(output)
	) {
		return "A build process was killed (SIGKILL). This usually means the build ran out of memory in the build environment; reduce the memory the build needs (e.g. build fewer things in parallel).";
	}
	return undefined;
}

export function killActiveProcess(deploymentId: string): boolean {
	const process = activeProcesses.get(deploymentId);
	if (!process) {
		return false;
	}

	try {
		logger.info("Killing active process for deployment", { deploymentId });
		process.kill("SIGTERM");
	} catch (error) {
		logger.error(
			"Failed to kill active process",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

	activeProcesses.delete(deploymentId);
	return true;
}

export function killAllActiveProcesses(): void {
	logger.info("Killing all active processes", {
		count: activeProcesses.size,
	});

	for (const [deploymentId, process] of activeProcesses.entries()) {
		try {
			logger.info("Killing process for deployment", { deploymentId });
			process.kill("SIGTERM");
		} catch (error) {
			logger.error(
				"Failed to kill process",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	activeProcesses.clear();
}

export async function execStream(
	command: string | string[],
	options: ExecStreamOptions = {},
): Promise<ExecStreamResult> {
	const { cwd, env, deploymentId, command: commandName } = options;
	const isDevelopment = process.env.NODE_ENV !== "production";
	const childEnvironment = getChildEnvironment(env);

	return await new Promise((resolve, reject) => {
		// Array commands are exact argv (no shell). String commands run through
		// a shell so operators like `&&`, quoting, and env references work —
		// naive .split(" ") turned `pnpm install --frozen-lockfile && pnpm build`
		// into positional args (pnpm then treats them as packages and flips
		// install into add-mode: "Unknown option: 'frozen-lockfile'").
		const child = Array.isArray(command)
			? spawn(command[0], command.slice(1), {
					cwd,
					env: childEnvironment,
					shell: false,
				})
			: spawn(command, {
					cwd,
					env: childEnvironment,
					shell: true,
				});

		if (deploymentId) {
			activeProcesses.set(deploymentId, child);
		}

		let stdout = "";
		let stderr = "";

		const stdoutLines = createLineReader((chunk) => {
			const text = redactUrlCredentials(chunk);
			stdout += text;

			if (isDevelopment) {
				process.stdout.write(text);
			}

			if (deploymentId) {
				const lines = text.split("\n").filter((line) => line.trim());
				for (const line of lines) {
					addLogEntry(deploymentId, BuildLogLevel.INFO, line, commandName);
				}
			}
		});
		const stderrLines = createLineReader((chunk) => {
			const text = redactUrlCredentials(chunk);
			stderr += text;

			if (isDevelopment) {
				process.stderr.write(text);
			}

			if (deploymentId) {
				const lines = text.split("\n").filter((line) => line.trim());
				for (const line of lines) {
					const level = getStderrLogLevel(line, commandName);
					addLogEntry(deploymentId, level, line, commandName);
				}
			}
		});

		// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
		child.stdout?.on("data", (data: Buffer) => stdoutLines.write(data));
		// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
		child.stderr?.on("data", (data: Buffer) => stderrLines.write(data));

		child.on("close", (code, signal) => {
			stdoutLines.end();
			stderrLines.end();
			if (deploymentId) {
				activeProcesses.delete(deploymentId);
			}
			const exitCode = exitCodeFor(code, signal);
			const memoryFailure =
				exitCode !== 0
					? describeMemoryFailure(exitCode, `${stdout}\n${stderr}`)
					: undefined;
			if (memoryFailure) {
				stderr += `${stderr.endsWith("\n") || !stderr ? "" : "\n"}${memoryFailure}\n`;
				if (deploymentId) {
					addLogEntry(
						deploymentId,
						BuildLogLevel.ERROR,
						memoryFailure,
						commandName,
					);
				}
			}

			const isRsyncShutdownError =
				(code === 19 || code === 20) &&
				(stderr.includes("SIGINT") ||
					stderr.includes("SIGTERM") ||
					stderr.includes("SIGHUP") ||
					stderr.includes("SIGUSR1"));

			const isShutdown = getIsShuttingDown() && isRsyncShutdownError;

			resolve({
				stdout,
				stderr,
				exitCode,
				isShutdown,
			});
		});

		child.on("error", (error) => {
			if (deploymentId) {
				activeProcesses.delete(deploymentId);
				addLogEntry(
					deploymentId,
					BuildLogLevel.ERROR,
					`Command failed: ${error.message}`,
					commandName,
				);
			}
			reject(error);
		});
	});
}
