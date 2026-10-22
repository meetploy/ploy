import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18802;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("env-vars emulator", () => {
	let emulatorProcess: ChildProcess | null = null;

	async function startEmulator(): Promise<void> {
		return await new Promise((resolve, reject) => {
			const projectDir = import.meta.dirname;

			// Clean up any existing .ploy data
			rm(join(projectDir, ".ploy"), { recursive: true, force: true }).catch(
				() => {},
			);

			emulatorProcess = spawn(
				"pnpm",
				[
					"run",
					"dev:test",
					"--",
					"--port",
					String(EMULATOR_PORT),
					"--no-watch",
				],
				{
					cwd: projectDir,
					stdio: ["pipe", "pipe", "pipe"],
					env: { ...process.env },
				},
			);

			let started = false;
			let stdoutData = "";
			let stderrData = "";

			emulatorProcess.stdout?.on("data", (data: Buffer) => {
				const output = data.toString();
				stdoutData += output;
				process.stdout.write(`[emulator stdout] ${output}`);
				if (!started && output.includes("Emulator running")) {
					started = true;
					setTimeout(() => resolve(), 500);
				}
			});

			emulatorProcess.stderr?.on("data", (data: Buffer) => {
				const output = data.toString();
				stderrData += output;
				process.stderr.write(`[emulator stderr] ${output}`);
				if (!started && output.includes("Emulator running")) {
					started = true;
					setTimeout(() => resolve(), 500);
				}
			});

			emulatorProcess.on("error", (err) => {
				if (!started) {
					reject(err);
				}
			});

			emulatorProcess.on("exit", (code) => {
				if (!started && code !== 0) {
					console.error(`Emulator exited with code ${code}`);
					console.error(`stdout: ${stdoutData}`);
					console.error(`stderr: ${stderrData}`);
					reject(new Error(`Emulator exited with code ${code}`));
				}
			});

			setTimeout(() => {
				if (!started) {
					reject(new Error("Emulator failed to start within 30 seconds"));
				}
			}, 30000);
		});
	}

	function stopEmulator(): void {
		if (emulatorProcess) {
			emulatorProcess.kill("SIGTERM");
			emulatorProcess = null;
		}
	}

	beforeAll(async () => {
		await startEmulator();
	}, 60000);

	afterAll(() => {
		stopEmulator();
	});

	test("returns hardcoded env var on root endpoint", async () => {
		const response = await fetch(EMULATOR_URL);
		expect(response.status).toBe(200);

		const text = await response.text();
		expect(text).toContain("APP_NAME: my-app");
	});

	test("returns all env vars via /vars endpoint", async () => {
		const response = await fetch(`${EMULATOR_URL}/vars`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			APP_NAME: string;
			SECRET_KEY: string;
			API_URL: string;
		};
		expect(data.APP_NAME).toBe("my-app");
		expect(data.SECRET_KEY).toBe("test-secret-key-123");
		expect(data.API_URL).toBe("https://api.example.com");
	});
});
