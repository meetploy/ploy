import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const execFileAsync = promisify(execFile);

const projectDir = import.meta.dirname;
const repoRoot = new URL("../..", import.meta.url).pathname;
const cliEntry = `${repoRoot}/packages/cli/dist/index.js`;
const appPort = 4318;
const dashboardPort = 5318;
const appBaseUrl = `http://localhost:${appPort}`;
const dashboardBaseUrl = `http://localhost:${dashboardPort}`;

async function waitForUrl(url: string, timeoutMs = 30000): Promise<void> {
	const start = Date.now();

	while (Date.now() - start < timeoutMs) {
		try {
			const response = await fetch(url);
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

	throw new Error(`Timed out waiting for ${url}`);
}

async function stopProcess(process: ChildProcess | null): Promise<void> {
	if (!process) {
		return;
	}

	process.kill("SIGTERM");
	await new Promise((resolve) => {
		setTimeout(resolve, 1000);
	});

	if (!process.killed) {
		process.kill("SIGKILL");
	}
}

describe("tanstack-start-prerender dev", () => {
	let devProcess: ChildProcess | null = null;

	beforeAll(async () => {
		await execFileAsync(
			"pnpm",
			[
				"turbo",
				"run",
				"build",
				"--filter=@meetploy/cli",
				"--filter=@meetploy/emulator",
			],
			{
				cwd: repoRoot,
			},
		);

		devProcess = spawn(
			"node",
			[
				cliEntry,
				"dev",
				"--port",
				String(appPort),
				"--dashboard-port",
				String(dashboardPort),
			],
			{
				cwd: projectDir,
				env: process.env,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);

		devProcess.stdout?.on("data", (chunk) => {
			process.stdout.write(chunk);
		});
		devProcess.stderr?.on("data", (chunk) => {
			process.stderr.write(chunk);
		});

		await waitForUrl(`${dashboardBaseUrl}/health`);
		await waitForUrl(`${appBaseUrl}/`);
	}, 180000);

	afterAll(async () => {
		await stopProcess(devProcess);
	});

	test("serves prerendered routes and api routes through ploy dev", async () => {
		const homeResponse = await fetch(`${appBaseUrl}/`);
		expect(homeResponse.status).toBe(200);
		expect(await homeResponse.text()).toContain(
			"Prerendered TanStack Start on Cloudflare",
		);

		const aboutResponse = await fetch(`${appBaseUrl}/about`);
		expect(aboutResponse.status).toBe(200);
		expect(await aboutResponse.text()).toContain(
			"About page rendered at build time",
		);

		const apiResponse = await fetch(`${appBaseUrl}/api/hello`);
		expect(apiResponse.status).toBe(200);
		expect(await apiResponse.json()).toEqual({
			capabilities: ["prerendered routes", "worker routes"],
			message: "hello from worker",
			pathname: "/api/hello",
		});

		const dashboardHealth = await fetch(`${dashboardBaseUrl}/health`);
		expect(dashboardHealth.status).toBe(200);
		expect(await dashboardHealth.json()).toEqual({ status: "ok" });
	}, 60000);
});
