import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18840;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("db-vector emulator", () => {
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

	async function post<T>(path: string, body: unknown): Promise<T> {
		const response = await fetch(`${EMULATOR_URL}${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(response.status).toBe(200);
		return (await response.json()) as T;
	}

	test("applies a migration that inserts a vector", async () => {
		const response = await fetch(`${EMULATOR_URL}/chunks/1`);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id: 1,
			agent_id: "seed",
			content: "seeded by a migration",
			embedding: "[0.6,0.8,0]",
		});
	});

	test("inserts Float32Array and JSON array embeddings", async () => {
		const data = await post<{ inserted: number }>("/chunks", [
			{ agentId: "a", content: "refund policy", embedding: [1, 0, 0] },
			{
				agentId: "a",
				content: "returns window",
				embedding: [0.9, 0.1, 0],
				encoding: "json",
			},
			{ agentId: "a", content: "shipping", embedding: [0, 1, 0] },
			{ agentId: "b", content: "other agent", embedding: [1, 0, 0] },
		]);
		expect(data.inserted).toBe(4);
	});

	test("returns the top-k matches of one partition above the threshold", async () => {
		const data = await post<{
			matches: Array<{ content: string; similarity: number }>;
		}>("/search", { agentId: "a", embedding: [1, 0, 0], threshold: 0.3 });

		expect(data.matches.map((match) => match.content)).toEqual([
			"refund policy",
			"returns window",
		]);
		expect(data.matches[0].similarity).toBe(1);
		expect(data.matches[1].similarity).toBeCloseTo(0.99388, 4);
	});

	test("applies the limit", async () => {
		const data = await post<{ matches: unknown[] }>("/search", {
			agentId: "a",
			embedding: [1, 0, 0],
			threshold: -1,
			limit: 1,
		});
		expect(data.matches).toHaveLength(1);
	});

	test("deletes a partition", async () => {
		const response = await fetch(`${EMULATOR_URL}/agents/a`, {
			method: "DELETE",
		});
		expect(await response.json()).toEqual({ deleted: 3 });

		const data = await post<{ matches: unknown[] }>("/search", {
			agentId: "a",
			embedding: [1, 0, 0],
			threshold: -1,
		});
		expect(data.matches).toEqual([]);
	});
});
