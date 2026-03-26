import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18798;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("state-simple emulator", () => {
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
		expect(text).toContain("State Test Worker");
		expect(text).toContain("/set");
		expect(text).toContain("/get");
		expect(text).toContain("/delete");
	});

	test("set and get a state entry", async () => {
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

	test("delete removes a state entry", async () => {
		// Set a value
		await fetch(`${EMULATOR_URL}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ key: "to-delete", value: "temporary" }),
		});

		// Verify it exists
		let getResponse = await fetch(`${EMULATOR_URL}/get?key=to-delete`);
		let getData = (await getResponse.json()) as { value: string | null };
		expect(getData.value).toBe("temporary");

		// Delete it
		const deleteResponse = await fetch(`${EMULATOR_URL}/delete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ key: "to-delete" }),
		});
		expect(deleteResponse.status).toBe(200);

		// Verify it's gone
		getResponse = await fetch(`${EMULATOR_URL}/get?key=to-delete`);
		getData = (await getResponse.json()) as { value: string | null };
		expect(getData.value).toBeNull();
	});

	test("overwrite an existing state entry", async () => {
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
});
