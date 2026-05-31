import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
	ensureTemporaryWranglerConfig,
	hasPackageDependencyInAncestors,
	readPloyConfigSync,
	resolveAgentSDKBindings,
	validatePloyConfig,
} from "@meetploy/tools/cli";

export function findViteBinary(projectDir: string): string {
	const localBin = join(projectDir, "node_modules", ".bin", "vite");
	if (existsSync(localBin)) {
		return localBin;
	}
	return "npx vite";
}

/**
 * Detects whether `projectDir` is a Cloudflare-Vite project: it has a
 * `vite.config.*` file AND `@meetploy/vite` (or `@cloudflare/vite-plugin`) is in
 * its deps (or in an ancestor's, to support monorepos).
 */
export function isCloudflareViteProject(projectDir: string): boolean {
	const viteConfigFiles = [
		"vite.config.ts",
		"vite.config.mts",
		"vite.config.js",
		"vite.config.mjs",
	];

	const hasViteConfig = viteConfigFiles.some((file) =>
		existsSync(join(projectDir, file)),
	);
	if (!hasViteConfig) {
		return false;
	}

	if (!existsSync(join(projectDir, "package.json"))) {
		return false;
	}

	try {
		return (
			hasPackageDependencyInAncestors(projectDir, "@meetploy/vite") ||
			hasPackageDependencyInAncestors(projectDir, "@cloudflare/vite-plugin")
		);
	} catch {
		return false;
	}
}

export interface StartCloudflareViteDevOptions {
	projectDir: string;
	port: number;
	host?: string;
	/** URL of the Ploy dashboard / mock server. */
	dashboardUrl: string;
	/** Path to ploy.yaml relative to projectDir. Defaults to `ploy.yaml`. */
	configPath?: string;
	/** When set, child stdout/stderr are piped and each line prefixed. */
	logPrefix?: string;
}

export interface ViteDevHandle {
	child: ChildProcess;
	/** Removes the temporary wrangler config and miniflare registry dir. */
	cleanup: () => Promise<void>;
}

/**
 * Spawns `vite` (with the Cloudflare vite plugin) against a Ploy project,
 * synthesizing a temporary `wrangler.json` from `ploy.yaml` when none
 * exists and isolating each project's miniflare registry under a fresh
 * temp dir. Returns the child plus a cleanup callback that the caller
 * must invoke when the process exits.
 */
export async function startCloudflareViteDev(
	options: StartCloudflareViteDevOptions,
): Promise<ViteDevHandle> {
	const { projectDir, port, host, dashboardUrl, configPath, logPrefix } =
		options;

	const rawConfig = readPloyConfigSync(projectDir, configPath);
	validatePloyConfig(rawConfig, configPath ?? "ploy.yaml");
	const config = resolveAgentSDKBindings(rawConfig);

	const temporaryWranglerConfig = await ensureTemporaryWranglerConfig(
		projectDir,
		config,
		{
			name: basename(projectDir),
		},
	);

	const temporaryRegistryDir = await mkdtemp(
		join(tmpdir(), `ploy-miniflare-${basename(projectDir)}-dev-`),
	);

	const cleanup = async (): Promise<void> => {
		await temporaryWranglerConfig.cleanup();
		try {
			await rm(temporaryRegistryDir, { force: true, recursive: true });
		} catch {
			// best-effort
		}
	};

	const viteBin = findViteBinary(projectDir);
	const viteArgs = ["--port", String(port), "--strictPort"];
	if (host) {
		viteArgs.push("--host", host);
	}

	const childEnv = {
		...process.env,
		MINIFLARE_REGISTRY_PATH: temporaryRegistryDir,
		PLOY_MOCK_SERVER_URL: dashboardUrl,
		PLOY_DASHBOARD_URL: dashboardUrl,
		PORT: String(port),
		WRANGLER_REGISTRY_PATH: temporaryRegistryDir,
	};

	const stdio = logPrefix ? "pipe" : "inherit";

	const spawnOpts = {
		cwd: projectDir,
		env: childEnv,
		stdio,
		shell: true,
	} as const;

	const child = viteBin.includes("npx")
		? spawn("npx", ["vite", ...viteArgs], spawnOpts)
		: spawn(viteBin, viteArgs, spawnOpts);

	if (logPrefix) {
		pipeWithPrefix(child.stdout, process.stdout, logPrefix);
		pipeWithPrefix(child.stderr, process.stderr, logPrefix);
	}

	return { child, cleanup };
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
