import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, test } from "vitest";

import { cloneOrUpdateRepository, gitAuthEnv } from "./git-operations.js";

const run = promisify(execFile);

describe("gitAuthEnv", () => {
	const dirs: string[] = [];

	afterEach(async () => {
		await Promise.all(
			dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
		);
	});

	test("scopes a basic auth header to the clone URL's origin", () => {
		const env = gitAuthEnv("https://github.com/acme/app.git", "ghs_secret");
		const header = Buffer.from("x-access-token:ghs_secret").toString("base64");

		expect(env).toMatchObject({
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
			GIT_CONFIG_VALUE_0: `AUTHORIZATION: Basic ${header}`,
		});
	});

	test("is visible to git without being persisted to .git/config", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ploy-git-auth-"));
		dirs.push(dir);
		await run("git", ["init", "-q", dir]);
		const env = {
			...process.env,
			...gitAuthEnv("https://github.com/acme/app.git", "ghs_secret"),
		};

		const { stdout } = await run(
			"git",
			["config", "--get", "http.https://github.com/.extraheader"],
			{ cwd: dir, env },
		);
		const config = await readFile(join(dir, ".git", "config"), "utf8");

		expect(stdout).toContain("AUTHORIZATION: Basic");
		expect(config).not.toContain("ghs_secret");
		expect(config).not.toContain("extraheader");
	});
	test("warm builds discard untrusted Git metadata while preserving ignored caches", async () => {
		const root = await mkdtemp(join(tmpdir(), "ploy-isolated-git-"));
		dirs.push(root);
		const source = join(root, "source");
		const checkout = join(root, "checkout");
		await run("git", ["init", "-q", source]);
		await writeFile(join(source, ".gitignore"), ".cache/\n");
		await run("git", ["add", "."], { cwd: source });
		await run(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.invalid",
				"commit",
				"-qm",
				"fixture",
			],
			{ cwd: source },
		);
		const { stdout } = await run("git", ["rev-parse", "HEAD"], { cwd: source });
		await mkdir(checkout);
		await cloneOrUpdateRepository(
			`file://${source}`,
			"synthetic",
			checkout,
			"deleted-branch",
			stdout.trim(),
			undefined,
			true,
		);
		await mkdir(join(checkout, ".cache"));
		await writeFile(join(checkout, ".cache", "sentinel"), "preserved");
		await run("git", ["config", "core.hooksPath", "/untrusted/hooks"], {
			cwd: checkout,
		});
		await cloneOrUpdateRepository(
			`file://${source}`,
			"synthetic",
			checkout,
			"deleted-branch",
			stdout.trim(),
			undefined,
			true,
		);
		expect(
			await readFile(join(checkout, ".git", "config"), "utf8"),
		).not.toContain("/untrusted/hooks");
		expect(await readFile(join(checkout, ".cache", "sentinel"), "utf8")).toBe(
			"preserved",
		);
	});

	// Regression: a Ploy Git repository whose default branch didn't exist yet
	// failed every preview build with "Failed to reset local changes: fatal:
	// ambiguous argument 'HEAD'", because the clone's HEAD was unborn.
	test("checks out a branch when the remote default branch doesn't exist", async () => {
		const root = await mkdtemp(join(tmpdir(), "ploy-unborn-head-"));
		dirs.push(root);
		const source = join(root, "source");
		const checkout = join(root, "checkout");
		await run("git", ["init", "-q", "-b", "main", source]);
		await run("git", ["checkout", "-q", "-b", "preview"], { cwd: source });
		await writeFile(join(source, "app.txt"), "preview build");
		await run("git", ["add", "."], { cwd: source });
		await run(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.invalid",
				"commit",
				"-qm",
				"fixture",
			],
			{ cwd: source },
		);
		const { stdout } = await run("git", ["rev-parse", "HEAD"], { cwd: source });
		// The default branch is `main`, which has no commits.
		await run("git", ["symbolic-ref", "HEAD", "refs/heads/main"], {
			cwd: source,
		});
		await mkdir(checkout);
		await writeFile(join(checkout, "stale.txt"), "left by a warm build");

		await cloneOrUpdateRepository(
			`file://${source}`,
			"synthetic",
			checkout,
			"preview",
			stdout.trim(),
			undefined,
			true,
		);

		expect(await readFile(join(checkout, "app.txt"), "utf8")).toBe(
			"preview build",
		);
		await expect(readFile(join(checkout, "stale.txt"))).rejects.toThrow();
	});
});
