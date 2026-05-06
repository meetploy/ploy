import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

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

	const childEnv = {
		...process.env,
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
		child.stdout?.on("data", (chunk: Buffer) => {
			process.stdout.write(prefixLines(chunk.toString(), prefix));
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			process.stderr.write(prefixLines(chunk.toString(), prefix));
		});
	}

	return child;
}

function prefixLines(text: string, prefix: string): string {
	const lines = text.split("\n");
	return lines
		.map((line, i) =>
			i === lines.length - 1 && line === "" ? line : `${prefix} ${line}`,
		)
		.join("\n");
}
