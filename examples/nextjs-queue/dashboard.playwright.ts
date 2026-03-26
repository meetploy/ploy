import { spawn, type ChildProcess } from "node:child_process";

import { test, expect } from "@playwright/test";

const NEXT_PORT = 3010;
const DASHBOARD_PORT = 4010;
const NEXT_URL = `http://localhost:${NEXT_PORT}`;
const DASHBOARD_URL = `http://localhost:${DASHBOARD_PORT}`;

let devProcess: ChildProcess | null = null;

async function startPloyDev(): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const projectDir = import.meta.dirname;

		devProcess = spawn(
			"pnpm",
			[
				"exec",
				"ploy",
				"dev",
				"--dashboard-port",
				String(DASHBOARD_PORT),
				"--",
				"--port",
				String(NEXT_PORT),
			],
			{
				cwd: projectDir,
				stdio: ["pipe", "pipe", "pipe"],
				env: {
					...process.env,
					NODE_ENV: "development",
				},
			},
		);

		let started = false;

		devProcess.stdout?.on("data", (data: Buffer) => {
			const output = data.toString();
			process.stdout.write(`[ploy dev] ${output}`);
			if (!started && output.includes("Ready")) {
				started = true;
				setTimeout(() => {
					resolve();
				}, 3000);
			}
		});

		devProcess.stderr?.on("data", (data: Buffer) => {
			process.stderr.write(`[ploy dev stderr] ${data.toString()}`);
		});

		devProcess.on("error", (err) => {
			if (!started) {
				reject(err);
			}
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

function stopPloyDev(): void {
	if (devProcess) {
		devProcess.kill("SIGTERM");
		devProcess = null;
	}
}

test.beforeAll(async () => {
	await startPloyDev();
});

test.afterAll(() => {
	stopPloyDev();
});

test.describe("Queue Dashboard", () => {
	test("shows queue message in dashboard after sending", async ({ page }) => {
		// Send a queue message via the API
		const queueResponse = await fetch(`${NEXT_URL}/api/queue`);
		const rawQueueData: unknown = await queueResponse.json();
		const queueData = rawQueueData as { success: boolean; messageId?: string };
		expect(queueData.success).toBe(true);
		expect(queueData.messageId).toBeDefined();
		const messageId = queueData.messageId!;

		// Navigate to the queue dashboard
		await page.goto(`${DASHBOARD_URL}/queues/TASKS`);

		// Wait for the message to appear in the table
		const truncatedId = messageId.slice(0, 8);
		await expect(page.getByText(truncatedId)).toBeVisible({ timeout: 10000 });
	});
});
