import { mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { getMigrationsDir } from "@meetploy/tools";

import {
	normalizePloyConfig,
	readPloyConfigFromDirectory,
	resolveBuildPloyConfig,
} from "./ploy-config.js";

describe("readPloyConfigFromDirectory", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `builder-ploy-config-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	test("resolves agentSDK bindings for builder deployments", async () => {
		await writeFile(
			join(testDir, "ploy.yaml"),
			`kind: worker
agentSDK: true
main: src/index.ts
`,
			"utf-8",
		);

		const config = await readPloyConfigFromDirectory(testDir);

		expect(config?.ai).toBe(true);
		expect(config?.state?.PLOY_AGENT_STATE).toBe("ploy_agent_state");
		expect(config?.fs?.PLOY_AGENT_FILES).toBe("ploy_agent_files");
		expect(config?.workflow?.PLOY_AGENT_WORKFLOW).toBe("ploy_agent_run");
		expect(config?.timer?.PLOY_AGENT_SCHEDULER).toBe("ploy_agent_scheduler");
	});

	test("rejects user-defined reserved PLOY bindings", async () => {
		await writeFile(
			join(testDir, "ploy.yaml"),
			`kind: worker
agentSDK: true
main: src/index.ts
workflow:
  PLOY_AGENT_WORKFLOW: agent_run
`,
			"utf-8",
		);

		await expect(readPloyConfigFromDirectory(testDir)).rejects.toThrow(
			"Bindings starting with 'PLOY_' are managed by Ploy",
		);
	});
});

describe("normalizePloyConfig", () => {
	test("expands raw agentSDK config objects used later in deployment processing", () => {
		const config = normalizePloyConfig({
			kind: "worker",
			agentSDK: true,
		});

		expect(config?.workflow?.PLOY_AGENT_WORKFLOW).toBe("ploy_agent_run");
		expect(config?.state?.PLOY_AGENT_STATE).toBe("ploy_agent_state");
		expect(config?.fs?.PLOY_AGENT_FILES).toBe("ploy_agent_files");
		expect(config?.timer?.PLOY_AGENT_SCHEDULER).toBe("ploy_agent_scheduler");
	});
});

describe("resolveBuildPloyConfig", () => {
	let repoDir: string;

	async function writeRepoFile(path: string, content: string): Promise<void> {
		await mkdir(dirname(join(repoDir, path)), { recursive: true });
		await writeFile(join(repoDir, path), content, "utf-8");
	}

	beforeEach(async () => {
		repoDir = join(tmpdir(), `builder-resolve-config-${String(Date.now())}`);
		await mkdir(repoDir, { recursive: true });
		await writeRepoFile(
			"ploy.yaml",
			`kind: worker
name: inferray
base: .
db:
  DB: inferray
cache:
  CACHE: inferray
cron:
  TICK: "*/5 * * * *"
`,
		);
		await writeRepoFile(
			"deploy/kr/ploy.yaml",
			`extends: ../../ploy.yaml
db:
  DB: instagewe
cache:
  CACHE: instagewe
`,
		);
		await writeRepoFile("migrations/0001_init.sql", "CREATE TABLE t (id INT);");
	});

	afterEach(async () => {
		await rm(repoDir, { recursive: true, force: true });
	});

	test("reads the variant config at ployConfigPath and builds from the root", async () => {
		const resolution = await resolveBuildPloyConfig(
			repoDir,
			// A polluted project base must not change which config is read.
			join(repoDir, "deploy/kr"),
			"deploy/kr/ploy.yaml",
		);

		expect(resolution.ployConfig).toEqual({
			kind: "worker",
			base: ".",
			db: { DB: "instagewe" },
			cache: { CACHE: "instagewe" },
			cron: { TICK: "*/5 * * * *" },
		});
		expect(resolution.workingDir).toBe(repoDir);
		expect(resolution.ployConfigDir).toBe(join(repoDir, "deploy/kr"));
		expect(resolution.logMessage).toMatch(
			/^Read ploy\.yaml from deploy\/kr\/ploy\.yaml \(extends ploy\.yaml; app directory: \.\)/,
		);
		expect(
			getMigrationsDir(
				resolution.workingDir,
				resolution.ployConfig ?? {},
				resolution.ployConfigDir,
			),
		).toBe(join(repoDir, "migrations"));
	});

	test("reads a standalone variant at ployConfigPath despite a stored base of '.'", async () => {
		await writeRepoFile(
			"deploy/kr/ploy.yaml",
			`kind: worker
base: .
migrations: ../../migrations
db:
  DB: instagewe
cache:
  CACHE: instagewe
`,
		);

		const resolution = await resolveBuildPloyConfig(
			repoDir,
			join(repoDir, "."),
			"deploy/kr/ploy.yaml",
		);

		expect(resolution.ployConfig?.db).toEqual({ DB: "instagewe" });
		expect(resolution.ployConfig?.cache).toEqual({ CACHE: "instagewe" });
		expect(resolution.workingDir).toBe(repoDir);
		expect(resolution.logMessage).toMatch(
			/^Read ploy\.yaml from deploy\/kr\/ploy\.yaml \(app directory: \.\)/,
		);
		expect(
			getMigrationsDir(
				resolution.workingDir,
				resolution.ployConfig ?? {},
				resolution.ployConfigDir,
			),
		).toBe(join(repoDir, "migrations"));
	});

	test("keeps an inherited migrations directory pointing at the same folder", async () => {
		await writeRepoFile(
			"ploy.yaml",
			`kind: worker
migrations: db/migrations
db:
  DB: inferray
`,
		);

		const resolution = await resolveBuildPloyConfig(
			repoDir,
			repoDir,
			"deploy/kr/ploy.yaml",
		);

		expect(
			getMigrationsDir(
				resolution.workingDir,
				resolution.ployConfig ?? {},
				resolution.ployConfigDir,
			),
		).toBe(join(repoDir, "db/migrations"));
	});

	test("fails instead of falling back to the root config when ployConfigPath is missing", async () => {
		await expect(
			resolveBuildPloyConfig(repoDir, repoDir, "deploy/jp/ploy.yaml"),
		).rejects.toThrow("ploy.yaml not found at deploy/jp/ploy.yaml");
	});

	test("reads the root config for the root project", async () => {
		const resolution = await resolveBuildPloyConfig(
			repoDir,
			repoDir,
			"ploy.yaml",
		);

		expect(resolution.ployConfig?.db).toEqual({ DB: "inferray" });
		expect(resolution.workingDir).toBe(repoDir);
	});

	test("honors the project's base directory when the config doesn't set one", async () => {
		await writeRepoFile("ploy.yaml", "kind: worker\ndb:\n  DB: main\n");

		const resolution = await resolveBuildPloyConfig(
			repoDir,
			join(repoDir, "apps/web"),
			"ploy.yaml",
		);

		expect(resolution.workingDir).toBe(join(repoDir, "apps/web"));
		expect(resolution.ployConfigDir).toBe(repoDir);
	});

	test("defaults to the config's directory without a base directory setting", async () => {
		await writeRepoFile("apps/web/ploy.yaml", "kind: worker\n");

		const resolution = await resolveBuildPloyConfig(
			repoDir,
			repoDir,
			"apps/web/ploy.yaml",
		);

		expect(resolution.workingDir).toBe(join(repoDir, "apps/web"));
	});

	test("legacy projects prefer the working directory config", async () => {
		await writeRepoFile("apps/web/ploy.yaml", "kind: worker\ndb:\n  DB: web\n");

		const resolution = await resolveBuildPloyConfig(
			repoDir,
			join(repoDir, "apps/web"),
		);

		expect(resolution.ployConfig?.db).toEqual({ DB: "web" });
		expect(resolution.workingDir).toBe(join(repoDir, "apps/web"));
		expect(resolution.ployConfigDir).toBe(join(repoDir, "apps/web"));
	});

	test("legacy projects build a root config that extends another file from its app directory", async () => {
		await writeRepoFile(
			"shared/ploy.base.yaml",
			"kind: worker\nbase: apps/api\n",
		);
		await writeRepoFile(
			"ploy.yaml",
			"extends: shared/ploy.base.yaml\ndb:\n  DB: api\n",
		);

		const resolution = await resolveBuildPloyConfig(repoDir, repoDir);

		expect(resolution.workingDir).toBe(join(repoDir, "apps/api"));
		expect(resolution.chain).toEqual([
			join(repoDir, "ploy.yaml"),
			join(repoDir, "shared/ploy.base.yaml"),
		]);
	});

	test("legacy projects report the searched paths when no config exists", async () => {
		const emptyRepo = join(repoDir, "empty");
		await mkdir(emptyRepo, { recursive: true });

		const resolution = await resolveBuildPloyConfig(emptyRepo, emptyRepo);

		expect(resolution.ployConfig).toBeNull();
		expect(resolution.logMessage).toBe(
			"No ploy.yaml found (searched: ./ploy.yaml)",
		);
	});
});
