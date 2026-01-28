import { spawn, type ChildProcess } from "node:child_process";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const NEXT_PORT = 3015;
const NEXT_URL = `http://localhost:${NEXT_PORT}`;

describe("nextjs-all", () => {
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

	// Database tests
	test("can initialize database schema", async () => {
		const response = await fetch(`${NEXT_URL}/api/init`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			success: boolean;
			message?: string;
			error?: string;
		};

		expect(data.success).toBe(true);
		expect(data.message).toBe("Database initialized");
	});

	test("can create and list users in database", async () => {
		// Create a user
		const createResponse = await fetch(`${NEXT_URL}/api/users`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Test User",
				email: `test-${Date.now()}@example.com`,
			}),
		});

		expect(createResponse.status).toBe(200);

		const createData = (await createResponse.json()) as {
			success: boolean;
			meta?: { last_row_id?: number };
			error?: string;
		};

		expect(createData.success).toBe(true);

		// List users
		const listResponse = await fetch(`${NEXT_URL}/api/users`);
		expect(listResponse.status).toBe(200);

		const listData = (await listResponse.json()) as {
			success: boolean;
			users?: Array<{ id: number; name: string; email: string }>;
			count?: number;
		};

		expect(listData.success).toBe(true);
		expect(listData.count).toBeGreaterThan(0);
	});

	// Queue tests
	test("queue binding is available via getPloyContext", async () => {
		const response = await fetch(`${NEXT_URL}/api/queue`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			success: boolean;
			messageId?: string;
			error?: string;
		};

		expect(data.success).toBe(true);
		expect(data.messageId).toBeDefined();
		expect(typeof data.messageId).toBe("string");
	});

	test("can send custom queue message via POST", async () => {
		const response = await fetch(`${NEXT_URL}/api/queue`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "custom", data: { test: true } }),
		});

		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			success: boolean;
			messageId?: string;
			error?: string;
		};

		expect(data.success).toBe(true);
		expect(data.messageId).toBeDefined();
	});

	// Workflow tests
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
});
