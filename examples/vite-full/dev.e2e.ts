import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const execFileAsync = promisify(execFile);

const projectDir = import.meta.dirname;
const repoRoot = new URL("../..", import.meta.url).pathname;
const cliEntry = `${repoRoot}/packages/cli/dist/index.js`;
const appPort = 4317;
const dashboardPort = 5317;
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

describe("vite-full dev", () => {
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
				// VITE_FULL_SECRET backs the `SECRET_KEY: $VITE_FULL_SECRET`
				// reference in ploy.yaml, exercising env-var resolution in the
				// Cloudflare Vite dev path.
				env: { ...process.env, VITE_FULL_SECRET: "vite-full-secret-xyz" },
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

	test("exposes ploy.yaml env vars under env.vars, never as bare env.*", async () => {
		const envResponse = await fetch(`${appBaseUrl}/api/env`);
		expect(envResponse.status).toBe(200);
		expect(await envResponse.json()).toEqual({
			// Hardcoded and `$`-referenced vars both resolve under env.vars.*.
			appName: "vite-full-demo",
			secretKey: "vite-full-secret-xyz",
			// They must not be reachable as bare env.<VAR> in local dev.
			leakedAppName: null,
			leakedSecretKey: null,
		});
	}, 30000);

	test("serves the app and worker routes through ploy dev", async () => {
		const homeResponse = await fetch(`${appBaseUrl}/`);
		expect(homeResponse.status).toBe(200);
		expect(await homeResponse.text()).toContain(
			"Ploy Cloudflare Vite Full-Stack App",
		);

		const apiResponse = await fetch(`${appBaseUrl}/api/hello`);
		expect(apiResponse.status).toBe(200);
		expect(await apiResponse.json()).toEqual({
			message: "hello from worker",
			pathname: "/api/hello",
			capabilities: ["static assets", "worker routes", "ploy db binding"],
		});

		const createUserResponse = await fetch(`${appBaseUrl}/api/users/test`, {
			method: "POST",
		});
		expect(createUserResponse.status).toBe(200);
		const createdUserPayload = (await createUserResponse.json()) as {
			success: boolean;
			user: {
				id: number;
				name: string;
				email: string;
				created_at: string;
			};
			count: number;
		};
		expect(createdUserPayload.success).toBe(true);
		expect(createdUserPayload.user.email).toContain("vite-worker-");
		expect(createdUserPayload.count).toBeGreaterThan(0);

		const latestUserResponse = await fetch(`${appBaseUrl}/api/users/latest`);
		expect(latestUserResponse.status).toBe(200);
		expect(await latestUserResponse.json()).toEqual({
			success: true,
			user: createdUserPayload.user,
			count: createdUserPayload.count,
		});

		const assetBindingResponse = await fetch(
			`${appBaseUrl}/api/docs-via-assets`,
		);
		expect(assetBindingResponse.status).toBe(200);
		expect(await assetBindingResponse.text()).toContain("Static docs page");

		const docsResponse = await fetch(`${appBaseUrl}/docs/`);
		expect(docsResponse.status).toBe(200);
		expect(await docsResponse.text()).toContain("Static docs page");

		const aboutResponse = await fetch(`${appBaseUrl}/about`);
		expect(aboutResponse.status).toBe(200);
		expect(await aboutResponse.text()).toContain("About page");

		const excludedWorkerFirstResponse = await fetch(`${appBaseUrl}/api/docs/`);
		expect(excludedWorkerFirstResponse.status).toBe(200);
		expect(await excludedWorkerFirstResponse.text()).toContain(
			"API docs served as an asset",
		);

		const spaResponse = await fetch(`${appBaseUrl}/settings/profile`, {
			headers: {
				Accept: "text/html",
			},
		});
		expect(spaResponse.status).toBe(200);
		expect(await spaResponse.text()).toContain(
			"Ploy Cloudflare Vite Full-Stack App",
		);

		const dashboardHealth = await fetch(`${dashboardBaseUrl}/health`);
		expect(dashboardHealth.status).toBe(200);
		expect(await dashboardHealth.json()).toEqual({ status: "ok" });
	}, 30000);
});
