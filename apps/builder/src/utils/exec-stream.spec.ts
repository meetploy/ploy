import { afterEach, describe, expect, test, vi } from "vitest";

import { execStream } from "./exec-stream.js";

afterEach(() => vi.unstubAllEnvs());

describe("execStream", () => {
	test("keeps the pnpm store identical across install and dependency add environments", async () => {
		vi.stubEnv("npm_config_store_dir", "/home/user/.local/share/pnpm/store");
		vi.stubEnv("npm_config_userconfig", "/platform/private.npmrc");
		vi.stubEnv("NPM_TOKEN", "platform-secret");
		for (const env of [{ NODE_ENV: "development" }, undefined]) {
			const result = await execStream(
				[
					process.execPath,
					"-e",
					"process.stdout.write(JSON.stringify({ store: process.env.npm_config_store_dir, config: process.env.npm_config_userconfig, token: process.env.NPM_TOKEN }))",
				],
				{ env },
			);
			expect(result.exitCode).toBe(0);
			expect(JSON.parse(result.stdout)).toEqual({
				store: "/home/user/.local/share/pnpm/store",
			});
		}
	});
	test("does not inherit arbitrary platform environment variables", async () => {
		const originalDatabaseUrl = process.env.DATABASE_URL;
		process.env.DATABASE_URL = "platform-database-url";

		try {
			const result = await execStream([
				process.execPath,
				"-e",
				'process.stdout.write(process.env.DATABASE_URL ?? "missing")',
			]);

			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("missing");
		} finally {
			if (originalDatabaseUrl === undefined) {
				delete process.env.DATABASE_URL;
			} else {
				process.env.DATABASE_URL = originalDatabaseUrl;
			}
		}
	});

	test("passes explicitly supplied build environment variables", async () => {
		const result = await execStream(
			[
				process.execPath,
				"-e",
				'process.stdout.write(process.env.DATABASE_URL ?? "missing")',
			],
			{ env: { DATABASE_URL: "project-database-url" } },
		);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("project-database-url");
	});

	test("string commands run through a shell so && chains work", async () => {
		const result = await execStream("echo first && echo second");

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("first");
		expect(result.stdout).toContain("second");
	});

	test("string commands propagate the failing command's exit code", async () => {
		const result = await execStream("echo before && exit 7");

		expect(result.exitCode).toBe(7);
		expect(result.stdout).toContain("before");
	});

	test("a failing first command short-circuits &&", async () => {
		const result = await execStream("exit 3 && echo after");

		expect(result.exitCode).toBe(3);
		expect(result.stdout).not.toContain("after");
	});

	test("array commands are exact argv without shell interpretation", async () => {
		const result = await execStream(["echo", "a", "&&", "echo", "b"]);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("a && echo b");
	});
});
