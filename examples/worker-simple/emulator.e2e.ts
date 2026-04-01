import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { createWaitUntilReceiver } from "./test-utils.js";

const EMULATOR_PORT = 18790;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("worker-simple emulator", () => {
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

	test("returns hello world on root endpoint", async () => {
		const response = await fetch(EMULATOR_URL);
		expect(response.status).toBe(200);

		const data = (await response.json()) as { message: string; id: string };
		expect(data.message).toBe("hello world");
		expect(data.id).toBeDefined();
	});

	test("forwards worker console.log output", async () => {
		// Reset captured output to only check from this point forward
		stdoutData = "";
		stderrData = "";

		// Make a request that triggers console.log in the worker
		const response = await fetch(EMULATOR_URL);
		expect(response.status).toBe(200);

		// Wait for the console.log output to be forwarded
		await new Promise((resolve) => setTimeout(resolve, 1000));

		// The worker logs "PLOY_CONSOLE_TEST: handling request" on every request.
		// The emulator should forward this via [workerd stdout] in its output.
		const allOutput = stdoutData + stderrData;
		expect(allOutput).toContain("PLOY_CONSOLE_TEST");
	});

	test("runs ctx.waitUntil work after the response returns", async () => {
		const receiver = await createWaitUntilReceiver();
		const delayMs = 400;

		try {
			const startedAt = Date.now();
			const response = await fetch(
				`${EMULATOR_URL}/wait-until?url=${encodeURIComponent(receiver.url)}&delayMs=${String(delayMs)}`,
			);
			const elapsedMs = Date.now() - startedAt;

			expect(response.status).toBe(200);
			expect(elapsedMs).toBeLessThan(delayMs);
			await expect(response.json()).resolves.toMatchObject({
				delayMs,
				scheduled: true,
			});

			const hit = await receiver.waitForHit();
			expect(hit.method).toBe("POST");
			expect(JSON.parse(hit.body)).toMatchObject({
				delayMs,
				source: "worker-simple",
			});
		} finally {
			await receiver.close();
		}
	});
});
