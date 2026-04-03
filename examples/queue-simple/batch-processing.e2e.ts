import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18802;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("queue-simple batch processing", () => {
	let emulatorProcess: ChildProcess | null = null;
	let emulatorOutput = "";

	async function startEmulator(): Promise<void> {
		return new Promise((resolve, reject) => {
			const projectDir = import.meta.dirname;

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

			const handleOutput = (output: string, stream: "stdout" | "stderr") => {
				emulatorOutput += output;
				if (stream === "stdout") {
					process.stdout.write(`[batch emulator stdout] ${output}`);
				} else {
					process.stderr.write(`[batch emulator stderr] ${output}`);
				}

				if (!started && output.includes("Emulator running")) {
					started = true;
					setTimeout(() => resolve(), 500);
				}
			};

			emulatorProcess.stdout?.on("data", (data: Buffer) => {
				const output = data.toString();
				stdoutData += output;
				handleOutput(output, "stdout");
			});

			emulatorProcess.stderr?.on("data", (data: Buffer) => {
				const output = data.toString();
				stderrData += output;
				handleOutput(output, "stderr");
			});

			emulatorProcess.on("error", (error) => {
				if (!started) {
					reject(error);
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

	async function waitForOutput(
		predicate: (output: string) => boolean,
		timeoutMs = 10000,
	): Promise<string> {
		const startTime = Date.now();

		while (Date.now() - startTime < timeoutMs) {
			if (predicate(emulatorOutput)) {
				return emulatorOutput;
			}

			await new Promise((resolve) => {
				setTimeout(resolve, 200);
			});
		}

		throw new Error(
			`Timed out waiting for matching emulator output:\n${emulatorOutput}`,
		);
	}

	beforeAll(async () => {
		await startEmulator();
	}, 60000);

	afterAll(() => {
		stopEmulator();
	});

	test("batches multiple single sends into one queue delivery", async () => {
		emulatorOutput = "";

		const responses = await Promise.all([
			fetch(`${EMULATOR_URL}/send`),
			fetch(`${EMULATOR_URL}/send`),
			fetch(`${EMULATOR_URL}/send`),
		]);

		for (const response of responses) {
			expect(response.status).toBe(200);
		}

		const payloads = await Promise.all(
			responses.map(
				(response) => response.json() as Promise<{ messageId: string }>,
			),
		);
		const messageIds = payloads.map((payload) => payload.messageId);

		expect(new Set(messageIds).size).toBe(3);

		const output = await waitForOutput((value) =>
			value.includes("Received batch:"),
		);

		expect(output).toContain("Received batch:");
		expect(output).toContain("size: 3");
		expect(output).not.toContain("Received message:");
	});
});
