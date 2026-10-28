import { spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18830;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;
const DASHBOARD_URL = `http://localhost:${EMULATOR_PORT + 1000}`;

interface InboxEmail {
	id: string;
	purpose: string;
	from: string | null;
	to: string;
	subject: string;
}

describe("worker-email emulator", () => {
	let emulatorProcess: ChildProcess | null = null;

	async function startEmulator(): Promise<void> {
		await new Promise((resolve, reject) => {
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
			let output = "";
			const onData = (data: Buffer) => {
				const text = data.toString();
				output += text;
				process.stdout.write(`[emulator] ${text}`);
				if (!started && text.includes("Emulator running")) {
					started = true;
					setTimeout(() => resolve(undefined), 500);
				}
			};
			emulatorProcess.stdout?.on("data", onData);
			emulatorProcess.stderr?.on("data", onData);

			emulatorProcess.on("error", (err) => {
				if (!started) {
					reject(err);
				}
			});

			emulatorProcess.on("exit", (code) => {
				if (!started && code !== 0) {
					console.error(`Emulator exited with code ${code}: ${output}`);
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

	beforeAll(async () => {
		await startEmulator();
	}, 60000);

	afterAll(() => {
		emulatorProcess?.kill("SIGTERM");
		emulatorProcess = null;
	});

	function send(body: unknown) {
		return fetch(`${EMULATOR_URL}/send`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	test("captures a sent email in the local inbox", async () => {
		const response = await send({
			to: ["jane@example.com", "john@example.com"],
			subject: "Hello from worker-email",
			text: "Hi there",
		});
		expect(response.status).toBe(200);
		const { id } = (await response.json()) as { id: string };
		expect(id).toBeTruthy();

		const inbox = await fetch(`${DASHBOARD_URL}/api/auth/emails`);
		const { emails } = (await inbox.json()) as { emails: InboxEmail[] };
		expect(emails.find((email) => email.id === id)).toMatchObject({
			purpose: "worker",
			from: "Example <hello@example.ploy.email>",
			to: "jane@example.com, john@example.com",
			subject: "Hello from worker-email",
		});
	});

	test("refuses an invalid recipient with a code", async () => {
		const response = await send({
			to: "not-an-address",
			subject: "Hello",
			text: "Hi",
		});
		expect(response.status).toBe(400);
		const body = (await response.json()) as { code: string };
		expect(body.code).toBe("invalid_recipient");
	});
});
