import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { readPloyConfigSync, resolveProjectEnvVars } from "@meetploy/tools/cli";

/**
 * Resolves the project's `env` section the same way the deployed worker does,
 * so `next dev` sees the exact variable names declared in ploy.yaml on
 * `process.env` — including hardcoded values and `$VAR` references whose name
 * differs from the key, neither of which Next's own dotenv loader can produce.
 *
 * Returns an empty record when there is no config or no `env` section.
 */
export function resolveNextDevEnvVars(
	projectDir: string,
	configPath?: string,
): Record<string, string> {
	try {
		const config = readPloyConfigSync(projectDir, configPath);
		return resolveProjectEnvVars(projectDir, config);
	} catch {
		// No ploy.yaml (or an unreadable one) just means no declared vars here;
		// the emulator surfaces config errors on its own path.
		return {};
	}
}

export function findNextBinary(projectDir: string): string {
	const localBin = join(projectDir, "node_modules", ".bin", "next");
	if (existsSync(localBin)) {
		return localBin;
	}
	return "npx next";
}

export interface SpawnNextDevOptions {
	projectDir: string;
	port: number;
	host?: string;
	/** URL of the Ploy dashboard / mock server. Forwarded as PLOY_MOCK_SERVER_URL. */
	dashboardUrl: string;
	/** Path to ploy.yaml, used to resolve the project's declared env vars. */
	configPath?: string;
	/** When set, child stdout/stderr are piped and each line prefixed. */
	logPrefix?: string;
}

export function spawnNextDev(options: SpawnNextDevOptions): ChildProcess {
	const nextBin = findNextBinary(options.projectDir);
	const nextArgs = ["dev", "-p", String(options.port)];
	if (options.host) {
		nextArgs.push("-H", options.host);
	}

	// Suppress ExperimentalWarning in the child Next.js process (node:sqlite)
	const suppressWarning = "--disable-warning=ExperimentalWarning";
	const nodeOptions = process.env.NODE_OPTIONS
		? `${process.env.NODE_OPTIONS} ${suppressWarning}`
		: suppressWarning;

	// ploy.yaml is the source of truth for what the deployed worker receives, so
	// its resolved values win over anything already in the shell environment —
	// matching how a hardcoded value in ploy.yaml cannot be overridden in
	// production. Next's own dotenv loader leaves pre-set variables alone, so
	// these also take precedence over `.env`/`.env.local`.
	const childEnv = {
		...process.env,
		...resolveNextDevEnvVars(options.projectDir, options.configPath),
		NODE_OPTIONS: nodeOptions,
		PLOY_MOCK_SERVER_URL: options.dashboardUrl,
		PORT: String(options.port),
	};

	const stdio = options.logPrefix ? "pipe" : "inherit";

	const spawnOpts = {
		cwd: options.projectDir,
		env: childEnv,
		stdio,
		shell: true,
	} as const;

	const child = nextBin.includes("npx")
		? spawn("npx", ["next", ...nextArgs], spawnOpts)
		: spawn(nextBin, nextArgs, spawnOpts);

	if (options.logPrefix) {
		const prefix = options.logPrefix;
		pipeWithPrefix(child.stdout, process.stdout, prefix);
		pipeWithPrefix(child.stderr, process.stderr, prefix);
	}

	return child;
}

/**
 * Pipes data from `source` to `sink`, prefixing each complete line with
 * `prefix`. Buffers any trailing partial line across chunks so that a line
 * split across two chunks still receives a single prefix at its start.
 */
function pipeWithPrefix(
	source: NodeJS.ReadableStream | null,
	sink: NodeJS.WritableStream,
	prefix: string,
): void {
	if (!source) {
		return;
	}
	let buffer = "";
	source.on("data", (chunk: Buffer | string) => {
		buffer +=
			typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		const newlineIdx = buffer.lastIndexOf("\n");
		if (newlineIdx === -1) {
			return;
		}
		const complete = buffer.slice(0, newlineIdx + 1);
		buffer = buffer.slice(newlineIdx + 1);
		const lines = complete.split("\n");
		// Trailing element after final \n is empty; drop it so we don't
		// prefix an empty line.
		lines.pop();
		for (const line of lines) {
			sink.write(`${prefix} ${line}\n`);
		}
	});
	source.on("end", () => {
		if (buffer.length > 0) {
			sink.write(`${prefix} ${buffer}\n`);
			buffer = "";
		}
	});
}
