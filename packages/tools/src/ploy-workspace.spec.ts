import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { validatePloyConfig } from "./ploy-config.js";
import {
	discoverProjects,
	findPloyRoot,
	loadWorkspaceConfig,
	validateWorkspaceConfig,
	validateWorkspaceProjectNames,
	type DiscoveredProject,
} from "./ploy-workspace.js";

describe("ploy-workspace scanner", () => {
	const temporaryDirs: string[] = [];

	async function makeTempDir(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "ploy-workspace-"));
		temporaryDirs.push(dir);
		return dir;
	}

	async function writePloyYaml(
		dir: string,
		body: string = "kind: worker\n",
	): Promise<void> {
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "ploy.yaml"), body, "utf-8");
	}

	afterEach(async () => {
		await Promise.all(
			temporaryDirs.splice(0).map(async (dir) => {
				await rm(dir, { force: true, recursive: true });
			}),
		);
	});

	describe("discoverProjects", () => {
		test("finds all ploy.yaml files under repoRoot", async () => {
			const root = await makeTempDir();
			await writePloyYaml(join(root, "apps/api"));
			await writePloyYaml(join(root, "apps/web"));

			const projects = await discoverProjects(root, {
				files: ["apps/api/ploy.yaml", "apps/web/ploy.yaml"],
			});

			expect(projects.map((p) => p.relativeDir)).toEqual([
				"apps/api",
				"apps/web",
			]);
			expect(projects.map((p) => p.name)).toEqual(["api", "web"]);
		});

		test("excludes node_modules by default", async () => {
			const root = await makeTempDir();
			await writePloyYaml(join(root, "apps/api"));
			await writePloyYaml(join(root, "node_modules/some-pkg"));

			const projects = await discoverProjects(root, {
				files: ["apps/api/ploy.yaml", "node_modules/some-pkg/ploy.yaml"],
			});

			expect(projects).toHaveLength(1);
			expect(projects[0].relativeDir).toBe("apps/api");
		});

		test("ignores the project copy a framework build leaves behind", async () => {
			// OpenNext copies the whole project tree — ploy.yaml included — into
			// .open-next, so a project that has been built once would otherwise be
			// discovered twice and rejected as a duplicate name.
			const root = await makeTempDir();
			await writePloyYaml(root);
			await writePloyYaml(
				join(root, ".open-next/server-functions/default/examples/api"),
			);
			await writePloyYaml(join(root, "packages/web/.vercel/output/web"));

			const projects = await discoverProjects(root);

			expect(projects.map((p) => p.relativeDir)).toEqual([""]);

			// Same for the cloud scanner, which is handed a file list instead of
			// walking the working tree.
			const scanned = await discoverProjects(root, {
				files: [
					"ploy.yaml",
					".open-next/server-functions/default/examples/api/ploy.yaml",
					"packages/web/.vercel/output/web/ploy.yaml",
				],
			});

			expect(scanned.map((p) => p.relativeDir)).toEqual([""]);
		});

		test("applies user-supplied exclude globs", async () => {
			const root = await makeTempDir();
			await writePloyYaml(join(root, "apps/api"));
			await writePloyYaml(join(root, "examples/sample"));
			await writePloyYaml(join(root, "templates/worker"));

			const projects = await discoverProjects(root, {
				exclude: ["examples/**", "templates/**"],
				files: [
					"apps/api/ploy.yaml",
					"examples/sample/ploy.yaml",
					"templates/worker/ploy.yaml",
				],
			});

			expect(projects.map((p) => p.relativeDir)).toEqual(["apps/api"]);
		});

		test("uses explicit name from ploy.yaml when present", async () => {
			const root = await makeTempDir();
			await writePloyYaml(
				join(root, "services/svc-1"),
				"kind: worker\nname: billing\n",
			);

			const projects = await discoverProjects(root, {
				files: ["services/svc-1/ploy.yaml"],
			});

			expect(projects[0].name).toBe("billing");
		});

		test("throws on duplicate project names", async () => {
			const root = await makeTempDir();
			await writePloyYaml(join(root, "a/api"));
			await writePloyYaml(join(root, "b/api"));

			await expect(
				discoverProjects(root, {
					files: ["a/api/ploy.yaml", "b/api/ploy.yaml"],
				}),
			).rejects.toThrow(/Duplicate project name 'api'/);
		});

		test("resolves extends and records the variant's app directory", async () => {
			const root = await makeTempDir();
			await writePloyYaml(root, "kind: worker\nname: app\ndb:\n  DB: main\n");
			await writePloyYaml(
				join(root, "deploy/kr"),
				"extends: ../../ploy.yaml\ndb:\n  DB: kr\n",
			);

			const projects = await discoverProjects(root, {
				files: ["ploy.yaml", "deploy/kr/ploy.yaml"],
			});

			expect(projects).toHaveLength(2);
			const [app, kr] = projects;
			expect(app.extends).toBeUndefined();
			expect(app.appDir).toBe(root);
			expect(kr.name).toBe("kr");
			expect(kr.config).toEqual({ kind: "worker", db: { DB: "kr" } });
			expect(kr.extends).toBe(join(root, "ploy.yaml"));
			expect(kr.appDir).toBe(root);
		});

		test("resolves base and extends against the enclosing git repository", async () => {
			const repo = await makeTempDir();
			await mkdir(join(repo, ".git"));
			const workspaceRoot = join(repo, "platform");
			await writePloyYaml(repo, "kind: worker\nbase: platform/app\n");
			await writePloyYaml(
				join(workspaceRoot, "app/variant"),
				"extends: ../../../ploy.yaml\n",
			);

			const [variant] = await discoverProjects(workspaceRoot, {
				files: ["app/variant/ploy.yaml"],
			});

			expect(variant.extends).toBe(join(repo, "ploy.yaml"));
			expect(variant.appDir).toBe(join(repo, "platform/app"));
		});

		test("rejects ploy.yaml that still has monorepo: true", async () => {
			const root = await makeTempDir();
			await writePloyYaml(
				join(root, "apps/legacy"),
				"kind: worker\nmonorepo: true\n",
			);

			await expect(
				discoverProjects(root, {
					files: ["apps/legacy/ploy.yaml"],
				}),
			).rejects.toThrow(/no longer supported/);
		});
	});

	describe("loadWorkspaceConfig", () => {
		test("returns null workspace when ploy-workspace.yaml is missing", async () => {
			const root = await makeTempDir();
			await writePloyYaml(join(root, "apps/api"));

			const result = await loadWorkspaceConfig(root);

			expect(result.workspace).toBeNull();
		});

		test("applies excludes from ploy-workspace.yaml", async () => {
			const root = await makeTempDir();
			await writePloyYaml(join(root, "apps/api"));
			await writePloyYaml(join(root, "examples/foo"));
			await writeFile(
				join(root, "ploy-workspace.yaml"),
				"exclude:\n  - examples/**\n",
				"utf-8",
			);

			const result = await loadWorkspaceConfig(root);

			expect(result.workspace?.exclude).toEqual(["examples/**"]);
			expect(result.projects.map((p) => p.relativeDir)).not.toContain(
				"examples/foo",
			);
		});

		test("rejects malformed exclude list", async () => {
			const root = await makeTempDir();
			await writeFile(
				join(root, "ploy-workspace.yaml"),
				"exclude: not-a-list\n",
				"utf-8",
			);

			await expect(loadWorkspaceConfig(root)).rejects.toThrow(
				/'exclude'.*must be an array/,
			);
		});
	});

	describe("findPloyRoot", () => {
		test("returns workspace when ploy-workspace.yaml is at root", async () => {
			const root = await makeTempDir();
			await writeFile(join(root, "ploy-workspace.yaml"), "", "utf-8");

			expect(findPloyRoot(root)).toEqual({ kind: "workspace", root });
		});

		test("returns project when sitting inside a project dir", async () => {
			const root = await makeTempDir();
			const projectDir = join(root, "apps/api");
			await writePloyYaml(projectDir);

			expect(findPloyRoot(projectDir)).toEqual({
				kind: "project",
				root: projectDir,
			});
		});

		test("closest project wins over an enclosing workspace marker", async () => {
			const root = await makeTempDir();
			await writeFile(join(root, "ploy-workspace.yaml"), "", "utf-8");
			const projectDir = join(root, "apps/api");
			await writePloyYaml(projectDir);

			expect(findPloyRoot(projectDir)).toEqual({
				kind: "project",
				root: projectDir,
			});
		});

		test("returns workspace when cwd has multiple subprojects but no markers above", async () => {
			const root = await makeTempDir();
			await writePloyYaml(join(root, "apps/api"));
			await writePloyYaml(join(root, "apps/web"));

			expect(findPloyRoot(root)).toEqual({ kind: "workspace", root });
		});

		test("returns project when cwd has a single subproject", async () => {
			const root = await makeTempDir();
			const projectDir = join(root, "apps/api");
			await writePloyYaml(projectDir);

			expect(findPloyRoot(root)).toEqual({
				kind: "project",
				root: projectDir,
			});
		});

		test("returns none when no markers and no subprojects", async () => {
			const root = await makeTempDir();

			expect(findPloyRoot(root)).toEqual({ kind: "none", root });
		});
	});

	describe("validateWorkspaceProjectNames", () => {
		test("passes when names are unique", () => {
			const projects: DiscoveredProject[] = [
				{
					name: "api",
					dir: "/r/apps/api",
					configPath: "/r/apps/api/ploy.yaml",
					relativeDir: "apps/api",
					config: {},
					appDir: "/r",
				},
				{
					name: "web",
					dir: "/r/apps/web",
					configPath: "/r/apps/web/ploy.yaml",
					relativeDir: "apps/web",
					config: {},
					appDir: "/r",
				},
			];

			expect(() => validateWorkspaceProjectNames(projects)).not.toThrow();
		});

		test("throws on duplicates with both paths in the message", () => {
			const projects: DiscoveredProject[] = [
				{
					name: "api",
					dir: "/r/a",
					configPath: "/r/a/ploy.yaml",
					relativeDir: "a",
					config: {},
					appDir: "/r",
				},
				{
					name: "api",
					dir: "/r/b",
					configPath: "/r/b/ploy.yaml",
					relativeDir: "b",
					config: {},
					appDir: "/r",
				},
			];

			expect(() => validateWorkspaceProjectNames(projects)).toThrow(
				/Duplicate project name 'api'.*'a'.*'b'/,
			);
		});
	});
});

describe("PloyConfig schema changes", () => {
	test("rejects monorepo field with a helpful pointer", () => {
		expect(() =>
			validatePloyConfig({ monorepo: true } as never, "ploy.yaml"),
		).toThrow(/no longer supported/);
	});

	test("accepts a valid name field", () => {
		const validated = validatePloyConfig(
			{ kind: "worker", name: "api" },
			"ploy.yaml",
		);
		expect(validated.name).toBe("api");
	});

	test("rejects an invalid name", () => {
		expect(() =>
			validatePloyConfig({ kind: "worker", name: "API" }, "ploy.yaml"),
		).toThrow(/Invalid project name/);
	});

	test("accepts a valid dev port", () => {
		const validated = validatePloyConfig(
			{ kind: "worker", dev: { port: 8800, host: "127.0.0.1" } },
			"ploy.yaml",
		);
		expect(validated.dev?.port).toBe(8800);
		expect(validated.dev?.host).toBe("127.0.0.1");
	});

	test("accepts an agent rules opt-out", () => {
		const validated = validatePloyConfig({ agentRules: false }, "ploy.yaml");
		expect(validated.agentRules).toBe(false);
	});

	test("rejects a non-boolean agent rules option", () => {
		expect(() =>
			validatePloyConfig({ agentRules: "false" } as never, "ploy.yaml"),
		).toThrow(/agentRules/);
	});

	test("rejects out-of-range dev port", () => {
		expect(() =>
			validatePloyConfig({ kind: "worker", dev: { port: 0 } }, "ploy.yaml"),
		).toThrow(/dev.port/);
	});
});

describe("validateWorkspaceConfig deploy", () => {
	test("accepts deploy rules", () => {
		expect(() =>
			validateWorkspaceConfig(
				{ deploy: { ignored_branches: "^assets/", skip_markers: ["[wip]"] } },
				"ploy-workspace.yaml",
			),
		).not.toThrow();
	});

	test("rejects an unsafe ignored branches pattern", () => {
		expect(() =>
			validateWorkspaceConfig(
				{ deploy: { ignored_branches: "^(a+)+$" } },
				"ploy-workspace.yaml",
			),
		).toThrow(
			/'deploy.ignored_branches' in ploy-workspace.yaml: .*too complex/,
		);
	});
});
