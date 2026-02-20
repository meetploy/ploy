import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18787;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;

describe("db-simple emulator", () => {
	let emulatorProcess: ChildProcess | null = null;
	let stdoutData = "";
	let stderrData = "";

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

	test("returns worker info on root endpoint", async () => {
		const response = await fetch(EMULATOR_URL);
		expect(response.status).toBe(200);

		const text = await response.text();
		expect(text).toContain("DB Test Worker");
		expect(text).toContain("/init");
		expect(text).toContain("/insert");
		expect(text).toContain("/users");
	});

	test("initializes database with /init", async () => {
		const response = await fetch(`${EMULATOR_URL}/init`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			success: boolean;
			message: string;
		};
		expect(data.success).toBe(true);
		expect(data.message).toBe("Database initialized");
	});

	test("inserts data with /insert", async () => {
		const response = await fetch(`${EMULATOR_URL}/insert`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Test User",
				email: "test@example.com",
			}),
		});

		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			success: boolean;
			meta: { rows_written: number };
		};
		expect(data.success).toBe(true);
		expect(data.meta.rows_written).toBe(1);
	});

	test("queries all users with /users", async () => {
		const response = await fetch(`${EMULATOR_URL}/users`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			success: boolean;
			users: Array<{ id: number; name: string; email: string }>;
			count: number;
		};
		expect(data.success).toBe(true);
		expect(data.count).toBeGreaterThan(0);
		expect(data.users).toBeInstanceOf(Array);
		expect(data.users[0]).toHaveProperty("name");
		expect(data.users[0]).toHaveProperty("email");
	});

	test("queries first user with /first", async () => {
		const response = await fetch(`${EMULATOR_URL}/first`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			user: { id: number; name: string; email: string } | null;
		};
		expect(data.user).toBeTruthy();
		expect(data.user).toHaveProperty("name");
		expect(data.user).toHaveProperty("email");
	});

	test("queries user by email with /user/:email", async () => {
		const response = await fetch(`${EMULATOR_URL}/user/test@example.com`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as { name: string | null };
		expect(data.name).toBe("Test User");
	});

	test("queries raw results with /raw", async () => {
		const response = await fetch(`${EMULATOR_URL}/raw`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as { raw: unknown[][] };
		expect(data.raw).toBeInstanceOf(Array);
		expect(data.raw.length).toBeGreaterThan(0);
		expect(data.raw[0]).toBeInstanceOf(Array);
	});

	test("persists data across requests", async () => {
		// Insert another user
		await fetch(`${EMULATOR_URL}/insert`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Another User",
				email: "another@example.com",
			}),
		});

		// Query all users
		const response = await fetch(`${EMULATOR_URL}/users`);
		const data = (await response.json()) as {
			success: boolean;
			users: Array<{ name: string; email: string }>;
			count: number;
		};

		expect(data.count).toBeGreaterThanOrEqual(2);
		const emails = data.users.map((u) => u.email);
		expect(emails).toContain("test@example.com");
		expect(emails).toContain("another@example.com");
	});

	test("forwards worker console.log output", async () => {
		// Reset captured output to only check from this point forward
		stdoutData = "";

		// Make a request that triggers console.log in the worker
		const response = await fetch(EMULATOR_URL);
		expect(response.status).toBe(200);

		// Wait for the console.log output to be forwarded
		await new Promise((resolve) => setTimeout(resolve, 1000));

		// The worker logs "PLOY_CONSOLE_TEST: handling request /" on every request.
		// The emulator should forward this via [workerd stdout] in its output.
		const allOutput = stdoutData + stderrData;
		expect(allOutput).toContain("PLOY_CONSOLE_TEST");
	});
});
