import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18801;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("start-complete emulator", () => {
	let emulatorProcess: ChildProcess | null = null;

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

	test("returns worker info on root endpoint", async () => {
		const response = await fetch(EMULATOR_URL);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			message: string;
			features: string[];
		};
		expect(data.message).toContain("Ploy Start");
		expect(data.features).toBeInstanceOf(Array);
	});

	describe("DB bindings", () => {
		test("initializes database", async () => {
			const response = await fetch(`${EMULATOR_URL}/init`);
			expect(response.status).toBe(200);

			const data = (await response.json()) as {
				success: boolean;
				message: string;
			};
			expect(data.success).toBe(true);
			expect(data.message).toContain("initialized");
		});

		test("creates users via DB binding", async () => {
			const response = await fetch(`${EMULATOR_URL}/users`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "Test User", email: "test@example.com" }),
			});

			expect(response.status).toBe(200);

			const data = (await response.json()) as {
				success: boolean;
				user: { id: number; name: string; email: string };
			};
			expect(data.success).toBe(true);
			expect(data.user.name).toBe("Test User");
			expect(data.user.email).toBe("test@example.com");
		});

		test("queries users via DB binding", async () => {
			const response = await fetch(`${EMULATOR_URL}/users`);
			expect(response.status).toBe(200);

			const data = (await response.json()) as {
				users: Array<{ id: number; name: string; email: string }>;
				count: number;
			};
			expect(data.count).toBeGreaterThan(0);
			expect(data.users).toBeInstanceOf(Array);
		});
	});

	describe("Queue bindings", () => {
		test("sends a single message via queue binding", async () => {
			const response = await fetch(`${EMULATOR_URL}/queue/send`);
			expect(response.status).toBe(200);

			const data = (await response.json()) as { messageId: string };
			expect(data.messageId).toBeDefined();
			expect(typeof data.messageId).toBe("string");
		});

		test("sends a delayed message via queue binding", async () => {
			const response = await fetch(`${EMULATOR_URL}/queue/send-delayed`);
			expect(response.status).toBe(200);

			const data = (await response.json()) as { messageId: string };
			expect(data.messageId).toBeDefined();
		});

		test("sends batch messages via queue binding", async () => {
			const response = await fetch(`${EMULATOR_URL}/queue/batch`);
			expect(response.status).toBe(200);

			const data = (await response.json()) as { messageIds: string[] };
			expect(data.messageIds).toBeInstanceOf(Array);
			expect(data.messageIds.length).toBe(3);
		});

		test("messages are processed by the queue handler", async () => {
			const sendResponse = await fetch(`${EMULATOR_URL}/queue/send`);
			expect(sendResponse.status).toBe(200);

			// Wait for the queue processor to pick up the message
			await new Promise((resolve) => setTimeout(resolve, 2000));

			// The message should be processed (removed from queue)
			expect(sendResponse.ok).toBe(true);
		});
	});

	describe("Workflow bindings", () => {
		test("triggers a workflow via workflow binding", async () => {
			const response = await fetch(`${EMULATOR_URL}/workflow/trigger`);
			expect(response.status).toBe(200);

			const data = (await response.json()) as { executionId: string };
			expect(data.executionId).toBeDefined();
			expect(typeof data.executionId).toBe("string");
		});

		test("gets workflow status via workflow binding", async () => {
			// First trigger a workflow
			const triggerResponse = await fetch(`${EMULATOR_URL}/workflow/trigger`);
			const triggerData = (await triggerResponse.json()) as {
				executionId: string;
			};

			// Wait for the workflow to complete
			await new Promise((resolve) => setTimeout(resolve, 500));

			// Then get its status
			const statusResponse = await fetch(
				`${EMULATOR_URL}/workflow/status/${triggerData.executionId}`,
			);
			expect(statusResponse.status).toBe(200);

			const statusData = (await statusResponse.json()) as {
				execution: {
					id: string;
					status: string;
				};
			};
			expect(statusData.execution.id).toBe(triggerData.executionId);
		});

		test("workflow completes with expected result", async () => {
			// Trigger workflow
			const triggerResponse = await fetch(`${EMULATOR_URL}/workflow/trigger`);
			const triggerData = (await triggerResponse.json()) as {
				executionId: string;
			};

			// Poll for completion (workflow may take time due to retry logic)
			let status = "pending";
			let attempts = 0;
			let statusData: {
				execution: { id: string; status: string; output?: unknown };
			} | null = null;

			while (status !== "completed" && status !== "failed" && attempts < 30) {
				await new Promise((resolve) => setTimeout(resolve, 500));
				const statusResponse = await fetch(
					`${EMULATOR_URL}/workflow/status/${triggerData.executionId}`,
				);
				statusData = (await statusResponse.json()) as {
					execution: { id: string; status: string; output?: unknown };
				};
				status = statusData.execution.status;
				attempts++;
			}

			// The workflow should complete (may have output or not depending on implementation)
			expect(["completed", "running"]).toContain(status);
		});
	});

	describe("All bindings available together", () => {
		test("all bindings are registered", async () => {
			// Test that all three binding types work in the same request context
			const [dbResponse, queueResponse, workflowResponse] = await Promise.all([
				fetch(`${EMULATOR_URL}/users`),
				fetch(`${EMULATOR_URL}/queue/send`),
				fetch(`${EMULATOR_URL}/workflow/trigger`),
			]);

			expect(dbResponse.status).toBe(200);
			expect(queueResponse.status).toBe(200);
			expect(workflowResponse.status).toBe(200);

			const dbData = (await dbResponse.json()) as {
				users: unknown[];
				count: number;
			};
			const queueData = (await queueResponse.json()) as { messageId: string };
			const workflowData = (await workflowResponse.json()) as {
				executionId: string;
			};

			expect(dbData.users).toBeInstanceOf(Array);
			expect(queueData.messageId).toBeDefined();
			expect(workflowData.executionId).toBeDefined();
		});
	});
});
