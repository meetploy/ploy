import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18810;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("cron-simple emulator", () => {
	let emulatorProcess: ChildProcess | null = null;
	let stdoutData = "";
	let stderrData = "";

	async function startEmulator(): Promise<void> {
		return new Promise((resolve, reject) => {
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

			emulatorProcess.stdout?.on("data", (data: Buffer) => {
				const output = data.toString();
				stdoutData += output;
				// Forward to console for CI visibility
				process.stdout.write(`[emulator stdout] ${output}`);
				if (!started && output.includes("Emulator running")) {
					started = true;
					// Give it a moment to fully initialize
					setTimeout(() => resolve(), 500);
				}
			});

			emulatorProcess.stderr?.on("data", (data: Buffer) => {
				const output = data.toString();
				stderrData += output;
				// Forward to console for CI visibility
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

			// Timeout after 30 seconds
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

	test("returns worker info on root endpoint", async () => {
		const response = await fetch(EMULATOR_URL);
		expect(response.status).toBe(200);

		const text = await response.text();
		expect(text).toContain("Cron Simple Example");
		expect(text).toContain("/status");
	});

	test("cron scheduler auto-triggers on startup (every-minute matches immediately)", async () => {
		// The * * * * * cron triggers immediately on scheduler start,
		// so by the time we check, the count should be >= 1
		const response = await fetch(`${EMULATOR_URL}/status`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			lastCronRun: { cron: string; time: string } | null;
			cronRunCount: number;
		};
		expect(data.cronRunCount).toBeGreaterThanOrEqual(1);
		expect(data.lastCronRun).not.toBeNull();
		expect(data.lastCronRun!.cron).toBe("* * * * *");
	});

	test("scheduled handler can be triggered via internal header", async () => {
		// Get current count before manual trigger
		const beforeResponse = await fetch(`${EMULATOR_URL}/status`);
		const beforeData = (await beforeResponse.json()) as {
			cronRunCount: number;
		};
		const countBefore = beforeData.cronRunCount;

		const scheduledTime = Date.now();
		const response = await fetch(EMULATOR_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Cron-Trigger": "true",
				"X-Ploy-Cron-Name": "EVERY_MINUTE",
				"X-Ploy-Cron-Expression": "* * * * *",
				"X-Ploy-Cron-Execution-Id": "test-exec-1",
				"X-Ploy-Cron-Scheduled-Time": String(scheduledTime),
			},
			body: JSON.stringify({
				cron: "* * * * *",
				scheduledTime,
			}),
		});

		expect(response.status).toBe(200);
		const result = (await response.json()) as {
			success: boolean;
		};
		expect(result.success).toBe(true);

		// Check that count incremented
		const afterResponse = await fetch(`${EMULATOR_URL}/status`);
		const afterData = (await afterResponse.json()) as {
			cronRunCount: number;
		};
		expect(afterData.cronRunCount).toBeGreaterThan(countBefore);
	});

	test("scheduled handler logs output", async () => {
		// Reset captured output
		stdoutData = "";
		stderrData = "";

		const scheduledTime = Date.now();
		const response = await fetch(EMULATOR_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Cron-Trigger": "true",
				"X-Ploy-Cron-Name": "EVERY_MINUTE",
				"X-Ploy-Cron-Expression": "* * * * *",
				"X-Ploy-Cron-Execution-Id": "test-exec-2",
				"X-Ploy-Cron-Scheduled-Time": String(scheduledTime),
			},
			body: JSON.stringify({
				cron: "* * * * *",
				scheduledTime,
			}),
		});

		expect(response.status).toBe(200);

		// Wait for console.log to be forwarded
		await new Promise((resolve) => setTimeout(resolve, 1000));

		const allOutput = stdoutData + stderrData;
		expect(allOutput).toContain("PLOY_CRON_TEST");
	});

	test("multiple cron triggers increment count", async () => {
		// Get current count
		const beforeResponse = await fetch(`${EMULATOR_URL}/status`);
		const beforeData = (await beforeResponse.json()) as {
			cronRunCount: number;
		};
		const countBefore = beforeData.cronRunCount;

		// Trigger 3 more times
		for (let i = 0; i < 3; i++) {
			const scheduledTime = Date.now();
			const response = await fetch(EMULATOR_URL, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Cron-Trigger": "true",
					"X-Ploy-Cron-Name": "EVERY_MINUTE",
					"X-Ploy-Cron-Expression": "* * * * *",
					"X-Ploy-Cron-Execution-Id": `test-exec-multi-${i}`,
					"X-Ploy-Cron-Scheduled-Time": String(scheduledTime + i),
				},
				body: JSON.stringify({
					cron: "* * * * *",
					scheduledTime: scheduledTime + i,
				}),
			});
			expect(response.status).toBe(200);
		}

		// Count should have increased by at least 3
		const afterResponse = await fetch(`${EMULATOR_URL}/status`);
		const afterData = (await afterResponse.json()) as {
			cronRunCount: number;
		};
		expect(afterData.cronRunCount).toBeGreaterThanOrEqual(countBefore + 3);
	});
});
