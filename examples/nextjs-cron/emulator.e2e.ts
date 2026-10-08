import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

const NEXT_PORT = 3015;
const NEXT_URL = `http://localhost:${NEXT_PORT}`;
// Dashboard port is NEXT_PORT + 1000
const EMULATOR_API_URL = `http://localhost:${NEXT_PORT + 1000}`;

interface CronTick {
	cron: string;
	scheduled_time: number;
}

async function readTicks(): Promise<CronTick[]> {
	const response = await fetch(`${NEXT_URL}/api/ticks`);
	if (!response.ok) {
		return [];
	}
	const data = (await response.json()) as {
		success: boolean;
		ticks?: CronTick[];
	};
	return data.ticks ?? [];
}

async function pollForTick(
	matches: (tick: CronTick) => boolean,
	timeoutMs: number,
): Promise<CronTick | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const tick = (await readTicks()).find(matches);
		if (tick) {
			return tick;
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	return null;
}

describe("nextjs-cron emulator", () => {
	let devProcess: ChildProcess | null = null;

	async function startPloyDev(): Promise<void> {
		return new Promise((resolve, reject) => {
			const projectDir = import.meta.dirname;

			devProcess = spawn(
				"pnpm",
				["exec", "ploy", "dev", "--", "--port", String(NEXT_PORT)],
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
				process.stdout.write(`[ploy dev stdout] ${output}`);
				if (!started && output.includes("Ready")) {
					started = true;
					// Give extra time for initPloyForDev and the cron scheduler
					setTimeout(() => resolve(), 3000);
				}
			});

			devProcess.stderr?.on("data", (data: Buffer) => {
				process.stderr.write(`[ploy dev stderr] ${data.toString()}`);
			});

			devProcess.on("error", (err) => {
				if (!started) reject(err);
			});

			devProcess.on("exit", (code) => {
				if (!started && code !== 0) {
					reject(new Error(`ploy dev exited with code ${String(code)}`));
				}
			});

			setTimeout(() => {
				if (!started) {
					reject(new Error("ploy dev failed to start within 90 seconds"));
				}
			}, 90000);
		});
	}

	beforeAll(async () => {
		const projectDir = import.meta.dirname;
		await rm(join(projectDir, ".ploy"), { recursive: true, force: true });

		await startPloyDev();
	}, 120000);

	afterAll(() => {
		devProcess?.kill("SIGTERM");
		devProcess = null;
	});

	test("scheduled handler runs on the declared schedule", async () => {
		const tick = await pollForTick((t) => t.cron === "*/5 * * * * *", 40000);

		expect(tick).not.toBeNull();
		expect(tick?.scheduled_time).toBeGreaterThan(0);
	}, 60000);

	test("the dashboard records the executions it dispatched", async () => {
		const executionsUrl = `${EMULATOR_API_URL}/api/cron/EVERY_5_SECONDS/executions`;
		const response = await fetch(executionsUrl);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			cronExpression: string;
			executions: { id: string; status: string }[];
		};
		expect(data.cronExpression).toBe("*/5 * * * * *");
		expect(data.executions.length).toBeGreaterThan(0);
		const executionId = data.executions[0].id;
		await vi.waitFor(
			async () => {
				const response = await fetch(executionsUrl);
				expect(response.status).toBe(200);
				const result = (await response.json()) as typeof data;
				expect(
					result.executions.find((execution) => execution.id === executionId)
						?.status,
				).toBe("COMPLETED");
			},
			{ timeout: 10000, interval: 100 },
		);
	});

	test("a trigger fired from the dashboard reaches the handler", async () => {
		const before = (await readTicks()).length;

		const response = await fetch(
			`${EMULATOR_API_URL}/api/cron/EVERY_MINUTE/trigger`,
			{ method: "POST" },
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });

		const tick = await pollForTick((t) => t.cron === "* * * * *", 10000);
		expect(tick).not.toBeNull();
		expect((await readTicks()).length).toBeGreaterThan(before);
	}, 30000);
});
