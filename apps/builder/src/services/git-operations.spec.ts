import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, test } from "vitest";

import { gitAuthEnv } from "./git-operations.js";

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
			GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${header}`,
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

		expect(stdout).toContain("AUTHORIZATION: basic");
		expect(config).not.toContain("ghs_secret");
		expect(config).not.toContain("extraheader");
	});
});
