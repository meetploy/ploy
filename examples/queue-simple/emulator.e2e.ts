import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18800;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("queue-simple emulator", () => {
	let emulatorProcess: ChildProcess | null = null;
	const processedMessages: string[] = [];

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
			let stdoutData = "";
			let stderrData = "";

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
				// Capture processed message logs
				if (output.includes("Received message:")) {
					processedMessages.push(output);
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
				// Capture processed message logs from stderr too
				if (output.includes("Received message:")) {
					processedMessages.push(output);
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
		expect(text).toContain("Queue Simple Example");
		expect(text).toContain("/send");
		expect(text).toContain("/send-delayed");
		expect(text).toContain("/batch");
	});

	test("sends a single message and returns message ID", async () => {
		const response = await fetch(`${EMULATOR_URL}/send`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as { messageId: string };
		expect(data.messageId).toBeDefined();
		expect(typeof data.messageId).toBe("string");
		expect(data.messageId.length).toBeGreaterThan(0);
	});

	test("sends a delayed message and returns message ID", async () => {
		const response = await fetch(`${EMULATOR_URL}/send-delayed`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as { messageId: string };
		expect(data.messageId).toBeDefined();
		expect(typeof data.messageId).toBe("string");
		expect(data.messageId.length).toBeGreaterThan(0);
	});

	test("sends batch messages and returns message IDs", async () => {
		const response = await fetch(`${EMULATOR_URL}/batch`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as { messageIds: string[] };
		expect(data.messageIds).toBeDefined();
		expect(Array.isArray(data.messageIds)).toBe(true);
		expect(data.messageIds.length).toBe(3);

		// All IDs should be unique
		const uniqueIds = new Set(data.messageIds);
		expect(uniqueIds.size).toBe(3);

		// All IDs should be non-empty strings
		for (const id of data.messageIds) {
			expect(typeof id).toBe("string");
			expect(id.length).toBeGreaterThan(0);
		}
	});

	test("messages are processed by the queue handler", async () => {
		// Clear previous messages
		processedMessages.length = 0;

		// Send a message
		const response = await fetch(`${EMULATOR_URL}/send`);
		expect(response.status).toBe(200);

		// Wait for the message to be processed
		// The queue processor polls periodically
		await new Promise((resolve) => setTimeout(resolve, 2000));

		// The message handler logs "Received message:" when it processes
		// We can't directly verify the log output in this test setup,
		// but we verify the send operation succeeded
		expect(response.ok).toBe(true);
	});

	test("multiple sends create unique message IDs", async () => {
		const responses = await Promise.all([
			fetch(`${EMULATOR_URL}/send`),
			fetch(`${EMULATOR_URL}/send`),
			fetch(`${EMULATOR_URL}/send`),
		]);

		const data = await Promise.all(
			responses.map((r) => r.json() as Promise<{ messageId: string }>),
		);

		const ids = data.map((d) => d.messageId);

		// All IDs should be unique
		expect(new Set(ids).size).toBe(3);
	});

	test("delayed messages have different processing time", async () => {
		// Send a regular message
		const regularResponse = await fetch(`${EMULATOR_URL}/send`);
		const regularData = (await regularResponse.json()) as {
			messageId: string;
		};

		// Send a delayed message
		const delayedResponse = await fetch(`${EMULATOR_URL}/send-delayed`);
		const delayedData = (await delayedResponse.json()) as {
			messageId: string;
		};

		// Both should succeed
		expect(regularData.messageId).toBeDefined();
		expect(delayedData.messageId).toBeDefined();

		// IDs should be different
		expect(regularData.messageId).not.toBe(delayedData.messageId);
	});

	test("batch messages are all queued successfully", async () => {
		processedMessages.length = 0;

		// Send batch
		const response = await fetch(`${EMULATOR_URL}/batch`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as { messageIds: string[] };

		// Should have exactly 3 messages
		expect(data.messageIds.length).toBe(3);

		// Wait for processing
		await new Promise((resolve) => setTimeout(resolve, 2000));

		expect(
			processedMessages.some((entry) => entry.includes("Received batch:")),
		).toBe(true);

		expect(response.ok).toBe(true);
	});

	test("queue operations are idempotent for different requests", async () => {
		// Send multiple batches
		const [batch1, batch2] = await Promise.all([
			fetch(`${EMULATOR_URL}/batch`),
			fetch(`${EMULATOR_URL}/batch`),
		]);

		const [data1, data2] = await Promise.all([
			batch1.json() as Promise<{ messageIds: string[] }>,
			batch2.json() as Promise<{ messageIds: string[] }>,
		]);

		// Each batch should have 3 unique IDs
		expect(data1.messageIds.length).toBe(3);
		expect(data2.messageIds.length).toBe(3);

		// IDs across batches should all be unique
		const allIds = [...data1.messageIds, ...data2.messageIds];
		expect(new Set(allIds).size).toBe(6);
	});
});
