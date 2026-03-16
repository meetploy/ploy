import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18791;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("cloudflare-compat emulator", () => {
	let emulatorProcess: ChildProcess | null = null;

	async function startEmulator(): Promise<void> {
		return await new Promise((resolve, reject) => {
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
					reject(
						new Error(
							`Emulator exited with code ${code}\nstdout: ${stdoutData}\nstderr: ${stderrData}`,
						),
					);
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

	test("initializes D1 and KV with Cloudflare-style APIs", async () => {
		const response = await fetch(`${EMULATOR_URL}/init`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			ok: boolean;
			exec: { count: number; duration: number };
		};
		expect(data.ok).toBe(true);
		expect(data.exec.count).toBe(1);
		expect(data.exec.duration).toBeGreaterThanOrEqual(0);
	});

	test("reads seeded D1 data through first()", async () => {
		await fetch(`${EMULATOR_URL}/init`);
		const response = await fetch(`${EMULATOR_URL}/user/ada`);
		const data = (await response.json()) as {
			user: { email: string; name: string } | null;
		};

		expect(data.user).toEqual({
			email: "ada@example.com",
			name: "Ada Lovelace",
		});
	});

	test("reads KV json metadata, bulk values, streams, and list()", async () => {
		await fetch(`${EMULATOR_URL}/init`);

		const settingsResponse = await fetch(`${EMULATOR_URL}/settings`);
		const settings = (await settingsResponse.json()) as {
			value: { theme: string } | null;
			metadata: { version: number } | null;
		};
		expect(settings).toEqual({
			value: { theme: "edge" },
			metadata: { version: 1 },
		});

		const bulkResponse = await fetch(`${EMULATOR_URL}/settings-bulk`);
		const bulk = (await bulkResponse.json()) as {
			settings: { theme: string } | null;
			missing: null;
		};
		expect(bulk).toEqual({
			settings: { theme: "edge" },
			missing: null,
		});

		const blobResponse = await fetch(`${EMULATOR_URL}/blob`);
		const blob = (await blobResponse.json()) as { text: string | null };
		expect(blob.text).toBe("hello from kv");

		const listResponse = await fetch(`${EMULATOR_URL}/list`);
		const listed = (await listResponse.json()) as {
			keys: Array<{ name: string }>;
			list_complete: boolean;
		};
		expect(listed.keys.map((key) => key.name)).toEqual(["app:settings"]);
		expect(listed.list_complete).toBe(true);
	});
});
