import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const NEXT_PORT = 3010;
const NEXT_URL = `http://localhost:${NEXT_PORT}`;
// Dashboard port is NEXT_PORT + 1000
const EMULATOR_API_URL = `http://localhost:${NEXT_PORT + 1000}`;

describe("nextjs-queue emulator", () => {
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
		// Clean up old emulator data from previous test runs
		const projectDir = import.meta.dirname;
		await rm(join(projectDir, ".ploy"), { recursive: true, force: true });

		await startPloyDev();
	}, 120000);

	afterAll(() => {
		stopAll();
	});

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

	test("can send custom message via POST", async () => {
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

	test("returns error for invalid POST request", async () => {
		const response = await fetch(`${NEXT_URL}/api/queue`, {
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
		expect(data.error).toContain("Action is required");
	});

	test("multiple queue sends return unique message IDs", async () => {
		const responses = await Promise.all([
			fetch(`${NEXT_URL}/api/queue`),
			fetch(`${NEXT_URL}/api/queue`),
			fetch(`${NEXT_URL}/api/queue`),
		]);

		const data = await Promise.all(
			responses.map(
				(r) =>
					r.json() as Promise<{
						success: boolean;
						messageId?: string;
					}>,
			),
		);

		const messageIds = data.map((d) => d.messageId);
		expect(new Set(messageIds).size).toBe(3);
	});

	test("queue messages are processed successfully", async () => {
		// Send a fresh message to verify processing works
		const response = await fetch(`${NEXT_URL}/api/queue`);
		const data = (await response.json()) as {
			success: boolean;
			messageId?: string;
		};
		expect(data.success).toBe(true);
		expect(data.messageId).toBeDefined();

		// Poll for up to 10 seconds waiting for the message to be acknowledged
		const maxAttempts = 20; // 20 attempts * 500ms = 10 seconds
		let processedMessage: { id: string; status: string } | null = null;

		for (let i = 0; i < maxAttempts; i++) {
			await new Promise((resolve) => setTimeout(resolve, 500));

			const messagesResponse = await fetch(
				`${EMULATOR_API_URL}/api/queue/TASKS/messages?limit=100`,
			);
			const messagesData = (await messagesResponse.json()) as {
				messages: Array<{ id: string; status: string }>;
			};

			// Check if our message has been acknowledged
			const message = messagesData.messages?.find(
				(m) => m.id === data.messageId,
			);
			if (message?.status === "ACKNOWLEDGED") {
				processedMessage = message;
				break;
			}
		}

		expect(processedMessage).not.toBeNull();
		expect(processedMessage?.status).toBe("ACKNOWLEDGED");
	}, 15000);
});
