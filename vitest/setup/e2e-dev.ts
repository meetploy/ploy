import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cliEntry = fileURLToPath(
	new URL("../../packages/cli/dist/index.js", import.meta.url),
);

export interface PloyDevServer {
	stop: () => Promise<void>;
}

function exitError(child: ChildProcess): Error | null {
	if (child.exitCode === null && child.signalCode === null) {
		return null;
	}
	return new Error(
		`ploy dev exited before it was ready (code ${String(child.exitCode)}, signal ${String(child.signalCode)})`,
	);
}

async function waitForUrl(
	child: ChildProcess,
	url: string,
	timeoutMs: number,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		const exited = exitError(child);
		if (exited) {
			throw exited;
		}

		try {
			const response = await fetch(url, {
				signal: AbortSignal.timeout(Math.max(deadline - Date.now(), 1)),
			});
			if (response.ok) {
				return;
			}
		} catch {
			// Service is still starting.
		}

		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});
	}

	throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for ${url}`);
}

async function stopProcess(child: ChildProcess): Promise<void> {
	if (exitError(child)) {
		return;
	}

	const exited = new Promise((resolve) => {
		child.once("exit", resolve);
	});
	child.kill("SIGTERM");

	const timedOut = await Promise.race([
		exited.then(() => false),
		new Promise<boolean>((resolve) => {
			setTimeout(() => resolve(true), 5000);
		}),
	]);
	if (timedOut) {
		child.kill("SIGKILL");
		await exited;
	}
}

/**
 * Starts `ploy dev` from the prebuilt CLI. The CLI is built before the e2e
 * suite runs (`pnpm test:e2e` and CI's `pnpm build:core`); rebuilding it here
 * would miss Turbo's cache whenever an earlier build e2e rewrote
 * pnpm-lock.yaml, spending the whole hook budget on a cold build.
 */
export async function startPloyDev(options: {
	projectDir: string;
	appPort: number;
	dashboardPort: number;
	readyTimeoutMs?: number;
}): Promise<PloyDevServer> {
	if (!existsSync(cliEntry)) {
		throw new Error(
			`${cliEntry} not found. Build the CLI first: pnpm turbo run build --filter=@meetploy/cli`,
		);
	}

	const readyTimeoutMs = options.readyTimeoutMs ?? 30000;
	const appBaseUrl = `http://localhost:${String(options.appPort)}`;
	const dashboardBaseUrl = `http://localhost:${String(options.dashboardPort)}`;

	const child = spawn(
		"node",
		[
			cliEntry,
			"dev",
			"--port",
			String(options.appPort),
			"--dashboard-port",
			String(options.dashboardPort),
		],
		{
			cwd: options.projectDir,
			env: process.env,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	child.stdout?.on("data", (chunk) => {
		process.stdout.write(chunk);
	});
	child.stderr?.on("data", (chunk) => {
		process.stderr.write(chunk);
	});

	try {
		await waitForUrl(child, `${dashboardBaseUrl}/health`, readyTimeoutMs);
		await waitForUrl(child, `${appBaseUrl}/`, readyTimeoutMs);
	} catch (error) {
		await stopProcess(child);
		throw error;
	}

	return { stop: () => stopProcess(child) };
}
