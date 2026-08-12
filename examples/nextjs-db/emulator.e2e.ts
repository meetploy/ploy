import { spawn, type ChildProcess } from "node:child_process";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const NEXT_PORT = 3014;
const NEXT_URL = `http://localhost:${NEXT_PORT}`;

/**
 * Covers the local-development half of the env var contract: `ploy dev` has to
 * put everything ploy.yaml declares on `process.env`, the way the deployed
 * worker does, so a Next.js app reads its configuration the same way in both
 * places. The production half is asserted in build.e2e.ts against the same
 * `/api/env` route.
 */
describe("nextjs-db emulator env vars", () => {
	let devProcess: ChildProcess | null = null;

	async function startPloyDev(): Promise<void> {
		return new Promise((resolve, reject) => {
			devProcess = spawn(
				"pnpm",
				["exec", "ploy", "dev", "--", "--port", String(NEXT_PORT)],
				{
					cwd: import.meta.dirname,
					stdio: ["pipe", "pipe", "pipe"],
					env: {
						...process.env,
						NODE_ENV: "development",
						// Resolves ploy.yaml's `RENAMED_SECRET: $EXAMPLE_SECRET`.
						EXAMPLE_SECRET: "secret-from-the-environment",
					},
				},
			);

			let started = false;

			devProcess.stdout?.on("data", (data: Buffer) => {
				const output = data.toString();
				process.stdout.write(`[ploy dev stdout] ${output}`);
				if (!started && output.includes("Ready")) {
					started = true;
					// Give initPloyForDev time to publish the dev context.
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
		await startPloyDev();
	}, 120000);

	afterAll(() => {
		if (devProcess) {
			devProcess.kill("SIGTERM");
			devProcess = null;
		}
	});

	test("declared env vars reach process.env and env.vars in dev", async () => {
		const response = await fetch(`${NEXT_URL}/api/env`);
		expect(response.status).toBe(200);

		const data = (await response.json()) as {
			processEnv: Record<string, string | null>;
			envVars: Record<string, string | null> | null;
		};

		// Hardcoded ploy.yaml values and a renamed reference: neither can come
		// from Next's own dotenv loading, so these only pass if Ploy populates
		// process.env.
		expect(data.processEnv.APP_NAME).toBe("nextjs-db-test");
		expect(data.processEnv.CUSTOM_GREETING).toBe("hello-from-ploy");
		expect(data.processEnv.RENAMED_SECRET).toBe("secret-from-the-environment");

		// The same values are mirrored on env.vars, matching production.
		expect(data.envVars).not.toBeNull();
		expect(data.envVars?.APP_NAME).toBe("nextjs-db-test");
		expect(data.envVars?.CUSTOM_GREETING).toBe("hello-from-ploy");
		expect(data.envVars?.RENAMED_SECRET).toBe("secret-from-the-environment");
	}, 30000);
});
