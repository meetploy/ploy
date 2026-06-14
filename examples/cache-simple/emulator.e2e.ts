import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18799;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("cache-simple emulator", () => {
	let emulatorProcess: ChildProcess | null = null;

	async function startEmulator(): Promise<void> {
		await new Promise((resolve, reject) => {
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
					setTimeout(() => resolve(undefined), 500);
				}
			});

			emulatorProcess.stderr?.on("data", (data: Buffer) => {
				const output = data.toString();
				stderrData += output;
				process.stderr.write(`[emulator stderr] ${output}`);
				if (!started && output.includes("Emulator running")) {
					started = true;
					setTimeout(() => resolve(undefined), 500);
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

		const text = await response.text();
		expect(text).toContain("Cache Test Worker");
		expect(text).toContain("/set");
		expect(text).toContain("/get");
	});

	test("set and get a cache entry", async () => {
		const setResponse = await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ key: "greeting", value: "hello world" }),
		});
		expect(setResponse.status).toBe(200);

		const setData = (await setResponse.json()) as { success: boolean };
		expect(setData.success).toBe(true);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=greeting`);
		expect(getResponse.status).toBe(200);

		const getData = (await getResponse.json()) as {
			key: string;
			value: string | null;
		};
		expect(getData.key).toBe("greeting");
		expect(getData.value).toBe("hello world");
	});

	test("get returns null for missing key", async () => {
		const response = await fetch(`${EMULATOR_URL}/get?key=nonexistent`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			key: string;
			value: string | null;
		};
		expect(data.value).toBeNull();
	});

	test("overwrite an existing cache entry", async () => {
		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ key: "counter", value: "1" }),
		});

		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ key: "counter", value: "2" }),
		});

		const response = await fetch(`${EMULATOR_URL}/get?key=counter`);
		const data = (await response.json()) as { value: string | null };
		expect(data.value).toBe("2");
	});

	test("entry expires after its ttl", async () => {
		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ key: "ephemeral", value: "soon-gone", ttl: 1 }),
		});

		// Immediately available
		let response = await fetch(`${EMULATOR_URL}/get?key=ephemeral`);
		let data = (await response.json()) as { value: string | null };
		expect(data.value).toBe("soon-gone");

		// Expired after the ttl elapses
		await new Promise((resolve) => setTimeout(resolve, 1500));

		response = await fetch(`${EMULATOR_URL}/get?key=ephemeral`);
		data = (await response.json()) as { value: string | null };
		expect(data.value).toBeNull();
	});
});
