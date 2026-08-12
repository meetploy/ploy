import { spawn, type ChildProcess } from "node:child_process";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const NEXT_PORT = 3014;
const NEXT_URL = `http://localhost:${NEXT_PORT}`;

/**
 * Covers the local-development half of the env var contract: under `ploy dev`,
 * a Next.js app has to see its `.env` entries on both `process.env` and
 * `env.vars`, the way the deployed worker does. Nothing is declared anywhere.
 * The production half is asserted in build.e2e.ts against the same `/api/env`
 * route.
 */
describe("nextjs-db emulator env vars", () => {
	let devProcess: ChildProcess | null = null;

	async function startPloyDev(): Promise<void> {
		return new Promise((resolve, reject) => {
			devProcess = spawn(
				"pnpm",
				["exec", "ploy", "dev", "--", "--port", String(NEXT_PORT)],
				{
					cwd: import.meta.dirname,
					stdio: ["pipe", "pipe", "pipe"],
					env: {
						...process.env,
						NODE_ENV: "development",
					},
				},
			);

			let started = false;

			devProcess.stdout?.on("data", (data: Buffer) => {
				const output = data.toString();
				process.stdout.write(`[ploy dev stdout] ${output}`);
				if (!started && output.includes("Ready")) {
					started = true;
					// Give initPloyForDev time to publish the dev context.
					setTimeout(() => resolve(), 3000);
				}
			});

			devProcess.stderr?.on("data", (data: Buffer) => {
				process.stderr.write(`[ploy dev stderr] ${data.toString()}`);
			});

			devProcess.on("error", (err) => {
				if (!started) reject(err);
			});

			devProcess.on("exit", (code) => {
				if (!started && code !== 0) {
					reject(new Error(`ploy dev exited with code ${String(code)}`));
				}
			});

			setTimeout(() => {
				if (!started) {
					reject(new Error("ploy dev failed to start within 90 seconds"));
				}
			}, 90000);
		});
	}

	beforeAll(async () => {
		await startPloyDev();
	}, 120000);

	afterAll(() => {
		if (devProcess) {
			devProcess.kill("SIGTERM");
			devProcess = null;
		}
	});

	test("env vars reach process.env and env.vars in dev", async () => {
		const response = await fetch(`${NEXT_URL}/api/env`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			processEnv: Record<string, string | null>;
			envVars: Record<string, string | null> | null;
		};

		// Next loads .env itself, so process.env is the easy half.
		expect(data.processEnv.APP_NAME).toBe("nextjs-db-test");
		expect(data.processEnv.CUSTOM_GREETING).toBe("hello-from-ploy");

		// env.vars is the half that needed fixing: production always provides it,
		// so local dev has to as well or the same code breaks in one place only.
		expect(data.envVars).not.toBeNull();
		expect(data.envVars?.APP_NAME).toBe("nextjs-db-test");
		expect(data.envVars?.CUSTOM_GREETING).toBe("hello-from-ploy");
	}, 30000);
});
