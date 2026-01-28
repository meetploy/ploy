import { spawn, type ChildProcess } from "node:child_process";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const NEXT_PORT = 3011;
const NEXT_URL = `http://localhost:${NEXT_PORT}`;
// Dashboard port is NEXT_PORT + 1000
const EMULATOR_API_URL = `http://localhost:${NEXT_PORT + 1000}`;

describe("nextjs-workflow emulator", () => {
	let devProcess: ChildProcess | null = null;

	async function startPloyDev(): Promise<void> {
		return new Promise((resolve, reject) => {
			const projectDir = import.meta.dirname;

			// Start ploy dev which handles both dashboard and Next.js
			devProcess = spawn(
				"pnpm",
				["exec", "ploy", "dev", "--", "--port", String(NEXT_PORT)],
				{
					cwd: projectDir,
					stdio: ["pipe", "pipe", "pipe"],
					env: {
						...process.env,
						// Ensure Next.js runs in development mode
						NODE_ENV: "development",
					},
				},
			);

			let started = false;

			devProcess.stdout?.on("data", (data: Buffer) => {
				const output = data.toString();
				process.stdout.write(`[ploy dev stdout] ${output}`);
				// Next.js outputs "Ready" when it's ready to serve
				if (!started && output.includes("Ready")) {
					started = true;
					// Give extra time for initPloyForDev to complete
					setTimeout(() => resolve(), 3000);
				}
			});

			devProcess.stderr?.on("data", (data: Buffer) => {
				const output = data.toString();
				process.stderr.write(`[ploy dev stderr] ${output}`);
			});

			devProcess.on("error", (err) => {
				if (!started) reject(err);
			});

			devProcess.on("exit", (code) => {
				if (!started && code !== 0) {
					reject(new Error(`ploy dev exited with code ${code}`));
				}
			});

			setTimeout(() => {
				if (!started) {
					reject(new Error("ploy dev failed to start within 90 seconds"));
				}
			}, 90000);
		});
	}

	function stopAll(): void {
		if (devProcess) {
			devProcess.kill("SIGTERM");
			devProcess = null;
		}
	}

	beforeAll(async () => {
		await startPloyDev();
	}, 120000);

	afterAll(() => {
		stopAll();
	});

	test("workflow binding is available via getPloyContext", async () => {
		const response = await fetch(`${NEXT_URL}/api/workflow`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			success: boolean;
			executionId?: string;
			error?: string;
		};

		expect(data.success).toBe(true);
		expect(data.executionId).toBeDefined();
		expect(typeof data.executionId).toBe("string");
	});

	test("can trigger workflow via POST", async () => {
		const response = await fetch(`${NEXT_URL}/api/workflow`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "square", value: 5 }),
		});

		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			success: boolean;
			executionId?: string;
			error?: string;
		};

		expect(data.success).toBe(true);
		expect(data.executionId).toBeDefined();
	});

	test("can get workflow execution status", async () => {
		// First trigger a workflow
		const triggerResponse = await fetch(`${NEXT_URL}/api/workflow`);
		const triggerData = (await triggerResponse.json()) as {
			success: boolean;
			executionId?: string;
		};

		expect(triggerData.executionId).toBeDefined();

		// Wait a bit for workflow to process
		await new Promise((resolve) => setTimeout(resolve, 500));

		// Then get its status
		const statusResponse = await fetch(
			`${NEXT_URL}/api/workflow?executionId=${triggerData.executionId}`,
		);
		expect(statusResponse.status).toBe(200);

		const statusData = (await statusResponse.json()) as {
			success: boolean;
			execution?: {
				id: string;
				status: string;
				output?: unknown;
			};
		};

		expect(statusData.success).toBe(true);
		expect(statusData.execution?.id).toBe(triggerData.executionId);
	});

	test("returns error for invalid POST request", async () => {
		const response = await fetch(`${NEXT_URL}/api/workflow`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});

		expect(response.status).toBe(400);

		const data = (await response.json()) as {
			success: boolean;
			error?: string;
		};

		expect(data.success).toBe(false);
		expect(data.error).toContain("required");
	});

	test("multiple workflow triggers return unique execution IDs", async () => {
		const responses = await Promise.all([
			fetch(`${NEXT_URL}/api/workflow`),
			fetch(`${NEXT_URL}/api/workflow`),
			fetch(`${NEXT_URL}/api/workflow`),
		]);

		const data = await Promise.all(
			responses.map(
				(r) =>
					r.json() as Promise<{
						success: boolean;
						executionId?: string;
					}>,
			),
		);

		const executionIds = data.map((d) => d.executionId);
		expect(new Set(executionIds).size).toBe(3);
	});

	test("workflow execution completes successfully within 10 seconds", async () => {
		// Trigger a workflow
		const response = await fetch(`${NEXT_URL}/api/workflow`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "double", value: 5 }),
		});

		const data = (await response.json()) as {
			success: boolean;
			executionId?: string;
		};

		expect(data.success).toBe(true);
		expect(data.executionId).toBeDefined();

		// Poll the emulator dashboard API for workflow completion
		const maxAttempts = 20; // 20 attempts * 500ms = 10 seconds
		let execution: { status: string; output?: unknown } | null = null;

		for (let i = 0; i < maxAttempts; i++) {
			await new Promise((resolve) => setTimeout(resolve, 500));

			const statusResponse = await fetch(
				`${EMULATOR_API_URL}/api/workflow/DATA_FLOW/executions/${data.executionId}`,
			);

			if (statusResponse.ok) {
				const statusData = (await statusResponse.json()) as {
					execution?: { status: string; output?: unknown };
				};

				if (
					statusData.execution?.status === "COMPLETED" ||
					statusData.execution?.status === "FAILED"
				) {
					execution = statusData.execution;
					break;
				}
			}
		}

		expect(execution).not.toBeNull();
		expect(execution?.status).toBe("COMPLETED");
		expect(execution?.output).toMatchObject({
			action: "double",
			originalValue: 5,
			processedValue: 10,
		});
	}, 15000);
});
