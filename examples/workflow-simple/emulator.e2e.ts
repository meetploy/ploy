import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18788;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("workflow-simple emulator", () => {
	let emulatorProcess: ChildProcess | null = null;

	async function waitForExecutionStatus(
		pathname: string,
		executionId: string,
		timeoutMs = 10000,
	): Promise<{
		id: string;
		status: string;
		error?: string;
		result?: unknown;
	}> {
		const startTime = Date.now();
		while (Date.now() - startTime < timeoutMs) {
			await new Promise((resolve) => setTimeout(resolve, 500));

			const statusResponse = await fetch(
				`${EMULATOR_URL}${pathname}/${executionId}`,
			);
			const execution = (await statusResponse.json()) as {
				id: string;
				status: string;
				error?: string;
				result?: unknown;
			};

			if (
				execution.status === "completed" ||
				execution.status === "failed" ||
				execution.status === "cancelled"
			) {
				return execution;
			}
		}

		throw new Error(
			`Workflow ${executionId} did not finish within ${String(timeoutMs)}ms`,
		);
	}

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
		expect(text).toContain("Workflow Simple Example");
		expect(text).toContain("/trigger");
		expect(text).toContain("/trigger-failing");
		expect(text).toContain("/status");
		expect(text).toContain("/status-failing");
		expect(text).toContain("/cancel");
		expect(text).toContain("/cancel-failing");
	});

	test("triggers a workflow and returns execution ID", async () => {
		const response = await fetch(`${EMULATOR_URL}/trigger`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			executionId: string;
			input: {
				orderId: string;
				customerId: string;
				amount: number;
				priority: string;
			};
			note: string;
		};
		expect(data.executionId).toBeDefined();
		expect(typeof data.executionId).toBe("string");
		expect(data.executionId.length).toBeGreaterThan(0);
		expect(data.input).toMatchObject({
			orderId: expect.stringMatching(/^order-/),
			customerId: "cust_demo_42",
			amount: 99.99,
			priority: "expedited",
		});
		expect(data.note).toContain("per-step input/output snapshots");
	});

	test("triggers a failing workflow and returns execution ID", async () => {
		const response = await fetch(`${EMULATOR_URL}/trigger-failing`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			executionId: string;
			input: {
				orderId: string;
				customerId: string;
				amount: number;
				priority: string;
			};
			note: string;
		};
		expect(data.executionId).toBeDefined();
		expect(typeof data.executionId).toBe("string");
		expect(data.executionId.length).toBeGreaterThan(0);
		expect(data.input).toMatchObject({
			orderId: expect.stringMatching(/^failed-order-/),
			customerId: "cust_demo_42",
			amount: 99.99,
			priority: "overnight",
		});
		expect(data.note).toContain("always fails");
		expect(data.note).toContain("workflow UI");
	});

	test("gets workflow execution status", async () => {
		// First trigger a workflow
		const triggerResponse = await fetch(`${EMULATOR_URL}/trigger`);
		const { executionId } = (await triggerResponse.json()) as {
			executionId: string;
		};

		// Wait a bit for the workflow to process
		await new Promise((resolve) => setTimeout(resolve, 500));

		// Get the status
		const statusResponse = await fetch(`${EMULATOR_URL}/status/${executionId}`);
		expect(statusResponse.status).toBe(200);

		const execution = (await statusResponse.json()) as {
			id: string;
			status: string;
			result?: unknown;
		};
		expect(execution.id).toBe(executionId);
		expect(execution.status).toBeDefined();
		// Status should be one of: pending, running, completed, failed, cancelled
		expect([
			"pending",
			"running",
			"completed",
			"failed",
			"cancelled",
		]).toContain(execution.status);
	});

	test("workflow completes with expected result", async () => {
		// Trigger a workflow
		const triggerResponse = await fetch(`${EMULATOR_URL}/trigger`);
		const { executionId } = (await triggerResponse.json()) as {
			executionId: string;
		};

		// Poll for completion (max 10 seconds)
		let execution: { id: string; status: string; result?: unknown } | null =
			null;
		const maxAttempts = 20;
		for (let i = 0; i < maxAttempts; i++) {
			await new Promise((resolve) => setTimeout(resolve, 500));

			const statusResponse = await fetch(
				`${EMULATOR_URL}/status/${executionId}`,
			);
			execution = (await statusResponse.json()) as {
				id: string;
				status: string;
				result?: unknown;
			};

			if (execution.status === "completed" || execution.status === "failed") {
				break;
			}
		}

		expect(execution).not.toBeNull();
		expect(execution!.status).toBe("completed");
		expect(execution!.result).toBeDefined();

		// The workflow should return orderId, paymentId, and trackingNumber
		const result = execution!.result as {
			orderId: string;
			customerId: string;
			invoiceId: string;
			paymentId: string;
			trackingNumber: string;
			carrier: string;
		};
		expect(result.orderId).toMatch(/^order-/);
		expect(result.customerId).toBe("cust_demo_42");
		expect(result.invoiceId).toMatch(/^inv_/);
		expect(result.paymentId).toBeDefined();
		expect(result.paymentId).toMatch(/^pay_/);
		expect(result.trackingNumber).toBeDefined();
		expect(result.trackingNumber).toMatch(/^TRACK_/);
		expect(result.carrier).toBe("UPS");
	});

	test("failing workflow exhausts retries and stays failed", async () => {
		const triggerResponse = await fetch(`${EMULATOR_URL}/trigger-failing`);
		const { executionId, input } = (await triggerResponse.json()) as {
			executionId: string;
			input: {
				orderId: string;
			};
		};

		const execution = await waitForExecutionStatus(
			"/status-failing",
			executionId,
			15000,
		);

		expect(execution.id).toBe(executionId);
		expect(execution.status).toBe("failed");
		// Stored with its stack trace, as in production.
		expect(execution.error).toContain(
			`Error: Card processor rejected charge for ${input.orderId}: gateway permanently unavailable`,
		);
	});

	test("can cancel a running workflow", async () => {
		// Trigger a workflow
		const triggerResponse = await fetch(`${EMULATOR_URL}/trigger`);
		const { executionId } = (await triggerResponse.json()) as {
			executionId: string;
		};

		// Cancel it
		const cancelResponse = await fetch(`${EMULATOR_URL}/cancel/${executionId}`);
		expect(cancelResponse.status).toBe(200);

		const cancelData = (await cancelResponse.json()) as { cancelled: boolean };
		expect(cancelData.cancelled).toBe(true);

		// Verify it's cancelled
		const statusResponse = await fetch(`${EMULATOR_URL}/status/${executionId}`);
		const execution = (await statusResponse.json()) as {
			id: string;
			status: string;
		};
		// Status should be cancelled (or completed if it finished before cancel)
		expect(["cancelled", "completed"]).toContain(execution.status);
	});

	test("multiple workflow executions run independently", async () => {
		// Trigger multiple workflows
		const [response1, response2, response3] = await Promise.all([
			fetch(`${EMULATOR_URL}/trigger`),
			fetch(`${EMULATOR_URL}/trigger`),
			fetch(`${EMULATOR_URL}/trigger`),
		]);

		const [data1, data2, data3] = await Promise.all([
			response1.json() as Promise<{ executionId: string }>,
			response2.json() as Promise<{ executionId: string }>,
			response3.json() as Promise<{ executionId: string }>,
		]);

		// All should have unique execution IDs
		const ids = [data1.executionId, data2.executionId, data3.executionId];
		expect(new Set(ids).size).toBe(3);

		// Wait for all to complete
		await new Promise((resolve) => setTimeout(resolve, 3000));

		// Check all completed
		const statuses = await Promise.all(
			ids.map(async (id) => {
				const response = await fetch(`${EMULATOR_URL}/status/${id}`);
				return response.json() as Promise<{ status: string }>;
			}),
		);

		for (const status of statuses) {
			expect(["completed", "running"]).toContain(status.status);
		}
	});
});
