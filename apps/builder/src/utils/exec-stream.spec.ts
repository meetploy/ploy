import { afterEach, describe, expect, test, vi } from "vitest";

import { addLogEntry } from "@/utils/add-log-entry.js";

import { BuildLogLevel } from "@meetploy/shared/build-enums";

import { describeMemoryFailure, execStream } from "./exec-stream.js";

vi.mock("@/utils/add-log-entry.js", () => ({ addLogEntry: vi.fn() }));

afterEach(() => vi.unstubAllEnvs());

// Regression: a Next.js build step killed by the OOM killer only logged
// "Command was killed with SIGKILL", and a step whose own shell was killed
// resolved with exit code 0 because the signal was ignored.
describe("execStream processes killed for memory", () => {
	test("reports a signal-killed command as failed with 128 + signal", async () => {
		const result = await execStream("kill -9 $$");

		expect(result.exitCode).toBe(137);
		expect(result.stderr).toContain("ran out of memory");
	});

	test("explains a child killed with SIGKILL in the build log", async () => {
		vi.mocked(addLogEntry).mockClear();
		const result = await execStream(
			"echo ' ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command was killed with SIGKILL (Forced termination): opennextjs-cloudflare build' >&2; exit 1",
			{
				deploymentId: "deployment",
				command: "pnpm opennextjs-cloudflare build",
			},
		);

		expect(result.exitCode).toBe(1);
		expect(addLogEntry).toHaveBeenCalledWith(
			"deployment",
			BuildLogLevel.ERROR,
			expect.stringContaining("ran out of memory"),
			"pnpm opennextjs-cloudflare build",
		);
	});

	test("points a V8 heap limit at NODE_OPTIONS", () => {
		expect(
			describeMemoryFailure(
				134,
				"FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory",
			),
		).toContain("NODE_OPTIONS=--max-old-space-size");
	});

	test("leaves ordinary failures alone", async () => {
		const result = await execStream("echo 'Type error' >&2; exit 1");

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe("Type error\n");
		expect(describeMemoryFailure(2, "compiled")).toBeUndefined();
	});
});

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
