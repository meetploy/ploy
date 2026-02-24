import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18811;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("timer-simple emulator", () => {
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
		expect(text).toContain("Timer Simple Example");
		expect(text).toContain("/set");
		expect(text).toContain("/log");
	});

	test("set and get a timer", async () => {
		const setResponse = await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "test-timer-1",
				delayMs: 30000,
				payload: { msg: "hello" },
			}),
		});
		expect(setResponse.status).toBe(200);
		const setData = (await setResponse.json()) as {
			success: boolean;
			id: string;
			scheduledTime: number;
		};
		expect(setData.success).toBe(true);
		expect(setData.id).toBe("test-timer-1");

		const getResponse = await fetch(`${EMULATOR_URL}/get`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "test-timer-1" }),
		});
		expect(getResponse.status).toBe(200);
		const getData = (await getResponse.json()) as {
			timer: {
				id: string;
				scheduledTime: number;
				payload: unknown;
			} | null;
		};
		expect(getData.timer).not.toBeNull();
		expect(getData.timer!.id).toBe("test-timer-1");
		expect(getData.timer!.payload).toEqual({ msg: "hello" });
	});

	test("get returns null for non-existent timer", async () => {
		const response = await fetch(`${EMULATOR_URL}/get`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "does-not-exist" }),
		});
		expect(response.status).toBe(200);
		const data = (await response.json()) as { timer: unknown };
		expect(data.timer).toBeNull();
	});

	test("delete removes a scheduled timer", async () => {
		// Set a timer
		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "to-delete",
				delayMs: 60000,
				payload: "deleteme",
			}),
		});

		// Verify it exists
		const beforeGet = await fetch(`${EMULATOR_URL}/get`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "to-delete" }),
		});
		const beforeData = (await beforeGet.json()) as { timer: unknown };
		expect(beforeData.timer).not.toBeNull();

		// Delete it
		const deleteResponse = await fetch(`${EMULATOR_URL}/delete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "to-delete" }),
		});
		expect(deleteResponse.status).toBe(200);

		// Verify it's gone
		const afterGet = await fetch(`${EMULATOR_URL}/get`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "to-delete" }),
		});
		const afterData = (await afterGet.json()) as { timer: unknown };
		expect(afterData.timer).toBeNull();
	});

	test("timer fires and calls timer handler", async () => {
		// Schedule timer 1 second in the future
		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "fire-test",
				delayMs: 500,
				payload: { action: "notify" },
			}),
		});

		// Wait for the timer processor to fire it (polls every 1s, stored in seconds)
		await new Promise((resolve) => setTimeout(resolve, 4000));

		// Check the timer log
		const logResponse = await fetch(`${EMULATOR_URL}/log`);
		expect(logResponse.status).toBe(200);
		const logData = (await logResponse.json()) as {
			entries: Array<{
				id: string;
				payload: unknown;
				scheduledTime: number;
				firedAt: number;
			}>;
		};

		const entry = logData.entries.find((e) => e.id === "fire-test");
		expect(entry).toBeDefined();
		expect(entry!.payload).toEqual({ action: "notify" });
	}, 15000);

	test("timer handler logs output", async () => {
		// Reset captured output
		stdoutData = "";
		stderrData = "";

		// Schedule timer that fires very soon
		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "log-test",
				delayMs: 500,
				payload: { msg: "log-check" },
			}),
		});

		// Wait for timer to fire and log
		await new Promise((resolve) => setTimeout(resolve, 4000));

		const allOutput = stdoutData + stderrData;
		expect(allOutput).toContain("PLOY_TIMER_TEST");
		expect(allOutput).toContain("log-test");
	}, 15000);

	test("replacing a timer with the same ID overwrites it", async () => {
		// Set a timer
		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "overwrite-test",
				delayMs: 60000,
				payload: "original",
			}),
		});

		// Overwrite with new payload and time
		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "overwrite-test",
				delayMs: 60000,
				payload: "replaced",
			}),
		});

		// Verify the timer has the new payload
		const getResponse = await fetch(`${EMULATOR_URL}/get`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "overwrite-test" }),
		});
		const getData = (await getResponse.json()) as {
			timer: { payload: unknown } | null;
		};
		expect(getData.timer).not.toBeNull();
		expect(getData.timer!.payload).toBe("replaced");
	});

	test("recurring timer fires multiple times", async () => {
		// Set a recurring timer with 2s interval that fires immediately
		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "recurring-test",
				delayMs: 500,
				payload: { type: "recurring" },
				intervalMs: 2000,
			}),
		});

		// Wait long enough for at least 2 fires (timer processor polls every 1s)
		await new Promise((resolve) => setTimeout(resolve, 7000));

		const logResponse = await fetch(`${EMULATOR_URL}/log`);
		const logData = (await logResponse.json()) as {
			entries: Array<{ id: string; intervalMs?: number }>;
		};

		const recurringEntries = logData.entries.filter(
			(e) => e.id === "recurring-test",
		);
		expect(recurringEntries.length).toBeGreaterThanOrEqual(2);
		expect(recurringEntries[0]!.intervalMs).toBe(2000);

		// Clean up - delete the recurring timer so it doesn't keep firing
		await fetch(`${EMULATOR_URL}/delete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "recurring-test" }),
		});
	}, 20000);

	test("fired one-shot timer is no longer retrievable", async () => {
		// Schedule timer that fires soon
		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "oneshot-gone",
				delayMs: 500,
				payload: "bye",
			}),
		});

		// Wait for it to fire
		await new Promise((resolve) => setTimeout(resolve, 4000));

		// Verify it fired
		const logResponse = await fetch(`${EMULATOR_URL}/log`);
		const logData = (await logResponse.json()) as {
			entries: Array<{ id: string }>;
		};
		expect(logData.entries.find((e) => e.id === "oneshot-gone")).toBeDefined();

		// Verify it's no longer pending (get returns null for fired timers)
		const getResponse = await fetch(`${EMULATOR_URL}/get`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "oneshot-gone" }),
		});
		const getData = (await getResponse.json()) as { timer: unknown };
		expect(getData.timer).toBeNull();
	}, 15000);
});
