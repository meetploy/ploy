import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18798;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("fs-simple emulator", () => {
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
					setTimeout(() => {
						resolve(undefined);
					}, 500);
				}
			});

			emulatorProcess.stderr?.on("data", (data: Buffer) => {
				const output = data.toString();
				stderrData += output;
				process.stderr.write(`[emulator stderr] ${output}`);
				if (!started && output.includes("Emulator running")) {
					started = true;
					setTimeout(() => {
						resolve(undefined);
					}, 500);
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
		expect(text).toBe("FS Test Worker");
	});

	test("put a file and get it back", async () => {
		const putResponse = await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "greeting.txt",
				value: "hello world",
				contentType: "text/plain",
			}),
		});
		expect(putResponse.status).toBe(200);

		const putData = (await putResponse.json()) as { success: boolean };
		expect(putData.success).toBe(true);

		const getResponse = await fetch(`${EMULATOR_URL}/get?key=greeting.txt`);
		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("text/plain");

		const body = await getResponse.text();
		expect(body).toBe("hello world");
	});

	test("get non-existent key returns 404", async () => {
		const response = await fetch(`${EMULATOR_URL}/get?key=nonexistent`);
		expect(response.status).toBe(404);
	});

	test("delete a file and verify it is gone", async () => {
		// Put a file
		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "to-delete.txt",
				value: "temporary",
				contentType: "text/plain",
			}),
		});

		// Verify it exists
		let getResponse = await fetch(`${EMULATOR_URL}/get?key=to-delete.txt`);
		expect(getResponse.status).toBe(200);
		const body = await getResponse.text();
		expect(body).toBe("temporary");

		// Delete it
		const deleteResponse = await fetch(`${EMULATOR_URL}/delete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ key: "to-delete.txt" }),
		});
		expect(deleteResponse.status).toBe(200);

		// Verify it's gone
		getResponse = await fetch(`${EMULATOR_URL}/get?key=to-delete.txt`);
		expect(getResponse.status).toBe(404);
	});

	test("put multiple files and list them all", async () => {
		// Put multiple files
		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "docs/readme.md",
				value: "# README",
				contentType: "text/markdown",
			}),
		});

		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "docs/guide.md",
				value: "# Guide",
				contentType: "text/markdown",
			}),
		});

		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "images/logo.png",
				value: "fake-png-data",
				contentType: "image/png",
			}),
		});

		const listResponse = await fetch(`${EMULATOR_URL}/list`);
		expect(listResponse.status).toBe(200);

		const listData = (await listResponse.json()) as {
			keys: Array<{ key: string; size: number; contentType: string }>;
		};
		expect(listData.keys).toBeDefined();
		expect(listData.keys.length).toBeGreaterThanOrEqual(3);

		const keys = listData.keys.map((k) => k.key);
		expect(keys).toContain("docs/readme.md");
		expect(keys).toContain("docs/guide.md");
		expect(keys).toContain("images/logo.png");
	});

	test("list with prefix filter", async () => {
		const listResponse = await fetch(`${EMULATOR_URL}/list?prefix=docs/`);
		expect(listResponse.status).toBe(200);

		const listData = (await listResponse.json()) as {
			keys: Array<{ key: string; size: number; contentType: string }>;
		};
		expect(listData.keys).toBeDefined();
		expect(listData.keys.length).toBeGreaterThanOrEqual(2);

		const keys = listData.keys.map((k) => k.key);
		expect(keys).toContain("docs/readme.md");
		expect(keys).toContain("docs/guide.md");
		expect(keys).not.toContain("images/logo.png");
	});

	test("overwrite a file and verify updated content", async () => {
		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "counter.txt",
				value: "1",
				contentType: "text/plain",
			}),
		});

		await fetch(`${EMULATOR_URL}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "counter.txt",
				value: "2",
				contentType: "text/plain",
			}),
		});

		const response = await fetch(`${EMULATOR_URL}/get?key=counter.txt`);
		expect(response.status).toBe(200);

		const body = await response.text();
		expect(body).toBe("2");
	});
});
