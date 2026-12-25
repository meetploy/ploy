import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
	mergeExtendedPloyConfig,
	resolvePloyConfigExtends,
	resolvePloyConfigExtendsSync,
} from "./ploy-config-extends.js";
import { loadPloyConfigFile } from "./ploy-config-file.js";
import { readPloyConfigSync } from "./ploy-config.js";

function loaderFor(files: Record<string, string>) {
	return (path: string) => files[path] ?? null;
}

describe("mergeExtendedPloyConfig", () => {
	test("child scalars override parent scalars", () => {
		const merged = mergeExtendedPloyConfig(
			{ kind: "worker", build: "pnpm build", log_level: "info" },
			"ploy.yaml",
			{ log_level: "debug" },
			"deploy/kr/ploy.yaml",
		);

		expect(merged).toEqual({
			kind: "worker",
			build: "pnpm build",
			log_level: "debug",
		});
	});

	test("merges binding maps per key and removes null bindings", () => {
		const merged = mergeExtendedPloyConfig(
			{
				db: { DB: "inferray", ANALYTICS: "analytics" },
				cache: { CACHE: "inferray" },
				cron: { CLEANUP: "0 * * * *" },
			},
			"ploy.yaml",
			{
				db: { DB: "instagewe" },
				cache: { CACHE: null } as unknown as Record<string, string>,
			},
			"deploy/kr/ploy.yaml",
		);

		expect(merged).toEqual({
			db: { DB: "instagewe", ANALYTICS: "analytics" },
			cron: { CLEANUP: "0 * * * *" },
		});
	});

	test("replaces objects and arrays wholesale", () => {
		const merged = mergeExtendedPloyConfig(
			{
				assets: { binding: "ASSETS", not_found_handling: "404-page" },
				compatibility_flags: ["a", "b"],
				auth: { binding: "AUTH_DB" },
			},
			"ploy.yaml",
			{
				assets: { binding: "STATIC" },
				compatibility_flags: ["c"],
			},
			"deploy/kr/ploy.yaml",
		);

		expect(merged).toEqual({
			assets: { binding: "STATIC" },
			compatibility_flags: ["c"],
			auth: { binding: "AUTH_DB" },
		});
	});

	test("does not inherit name, dev or extends", () => {
		const merged = mergeExtendedPloyConfig(
			{
				name: "inferray",
				dev: { port: 3000 },
				extends: "../base.yaml",
				kind: "worker",
			},
			"ploy.yaml",
			{},
			"deploy/kr/ploy.yaml",
		);

		expect(merged).toEqual({ kind: "worker" });
	});

	test("rebases an inherited migrations path to the child's directory", () => {
		const merged = mergeExtendedPloyConfig(
			{ migrations: "db/migrations" },
			"ploy.yaml",
			{},
			"deploy/kr/ploy.yaml",
		);

		expect(merged.migrations).toBe("../../db/migrations");
	});

	test("keeps a child's own migrations path as written", () => {
		const merged = mergeExtendedPloyConfig(
			{ migrations: "db/migrations" },
			"ploy.yaml",
			{ migrations: "migrations" },
			"deploy/kr/ploy.yaml",
		);

		expect(merged.migrations).toBe("migrations");
	});
});

describe("resolvePloyConfigExtends", () => {
	test("returns a config without extends unchanged, app dir = its directory", async () => {
		const resolved = await resolvePloyConfigExtends(
			{ kind: "worker", db: { DB: "main" } },
			"apps/api/ploy.yaml",
			async () => null,
		);

		expect(resolved).toEqual({
			config: { kind: "worker", db: { DB: "main" } },
			chain: ["apps/api/ploy.yaml"],
			appDir: "apps/api",
		});
	});

	test("resolves a variant against the root config with the root as app dir", async () => {
		const files = {
			"ploy.yaml":
				"kind: worker\nname: inferray\ndb:\n  DB: inferray\ncron:\n  TICK: '* * * * *'\n",
		};

		const resolved = await resolvePloyConfigExtends(
			{ extends: "../../ploy.yaml", db: { DB: "instagewe" } },
			"deploy/kr/ploy.yaml",
			async (path) => loaderFor(files)(path),
		);

		expect(resolved).toEqual({
			config: {
				kind: "worker",
				db: { DB: "instagewe" },
				cron: { TICK: "* * * * *" },
			},
			chain: ["deploy/kr/ploy.yaml", "ploy.yaml"],
			appDir: ".",
		});
	});

	test("uses the merged base as app dir", () => {
		const resolved = resolvePloyConfigExtendsSync(
			{ extends: "../../apps/web/ploy.yaml" },
			"deploy/kr/ploy.yaml",
			loaderFor({ "apps/web/ploy.yaml": "kind: worker\nbase: apps/web/\n" }),
		);

		expect(resolved.appDir).toBe("apps/web");
	});

	test("follows multi-level chains, nearest config winning", () => {
		const resolved = resolvePloyConfigExtendsSync(
			{ extends: "../mid.yaml", db: { DB: "leaf" } },
			"variants/leaf/ploy.yaml",
			loaderFor({
				"variants/mid.yaml":
					"extends: ../ploy.yaml\ndb:\n  DB: mid\n  OTHER: mid\n",
				"ploy.yaml": "kind: worker\ndb:\n  DB: root\n",
			}),
		);

		expect(resolved.config).toEqual({
			kind: "worker",
			db: { DB: "leaf", OTHER: "mid" },
		});
		expect(resolved.chain).toEqual([
			"variants/leaf/ploy.yaml",
			"variants/mid.yaml",
			"ploy.yaml",
		]);
		expect(resolved.appDir).toBe(".");
	});

	test("rejects cycles", () => {
		expect(() =>
			resolvePloyConfigExtendsSync(
				{ extends: "b.yaml" },
				"a.yaml",
				loaderFor({ "b.yaml": "extends: a.yaml\n" }),
			),
		).toThrow(/Circular 'extends'.*a\.yaml -> b\.yaml -> a\.yaml/);
	});

	test("rejects chains deeper than five levels", () => {
		const files: Record<string, string> = {};
		for (let i = 1; i <= 6; i++) {
			files[`c${String(i)}.yaml`] = `extends: c${String(i + 1)}.yaml\n`;
		}
		files["c7.yaml"] = "kind: worker\n";

		expect(() =>
			resolvePloyConfigExtendsSync(
				{ extends: "c1.yaml" },
				"c0.yaml",
				loaderFor(files),
			),
		).toThrow(/deeper than 5 levels/);
	});

	test("rejects paths that escape the root", () => {
		expect(() =>
			resolvePloyConfigExtendsSync(
				{ extends: "../../ploy.yaml" },
				"deploy/ploy.yaml",
				loaderFor({}),
			),
		).toThrow(/points outside the repository/);
	});

	test("rejects absolute paths", () => {
		expect(() =>
			resolvePloyConfigExtendsSync(
				{ extends: "/etc/ploy.yaml" },
				"ploy.yaml",
				loaderFor({}),
			),
		).toThrow(/must be a relative path/);
	});

	test("fails when the extended config does not exist", async () => {
		await expect(
			resolvePloyConfigExtends(
				{ extends: "../missing.yaml" },
				"deploy/ploy.yaml",
				async () => null,
			),
		).rejects.toThrow(/points to missing\.yaml, which does not exist/);
	});
});

describe("loading ploy.yaml files with extends", () => {
	const temporaryDirs: string[] = [];

	async function makeRepo(files: Record<string, string>): Promise<string> {
		const root = await mkdtemp(join(tmpdir(), "ploy-extends-"));
		temporaryDirs.push(root);
		await mkdir(join(root, ".git"));
		for (const [path, content] of Object.entries(files)) {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), content, "utf-8");
		}
		return root;
	}

	afterEach(async () => {
		await Promise.all(
			temporaryDirs.splice(0).map(async (dir) => {
				await rm(dir, { force: true, recursive: true });
			}),
		);
	});

	const repoFiles = {
		"ploy.yaml": "kind: worker\nmigrations: db\ndb:\n  DB: inferray\n",
		"deploy/kr/ploy.yaml": "extends: ../../ploy.yaml\ndb:\n  DB: instagewe\n",
	};

	test("loadPloyConfigFile returns the merged config and directories", async () => {
		const root = await makeRepo(repoFiles);

		const loaded = await loadPloyConfigFile(root, "deploy/kr/ploy.yaml");

		expect(loaded).toEqual({
			config: {
				kind: "worker",
				migrations: "../../db",
				db: { DB: "instagewe" },
			},
			chain: ["deploy/kr/ploy.yaml", "ploy.yaml"],
			appDir: ".",
			configPath: "deploy/kr/ploy.yaml",
			absoluteConfigDir: join(root, "deploy/kr"),
			absoluteAppDir: root,
		});
	});

	test("loadPloyConfigFile returns null for a missing file", async () => {
		const root = await makeRepo(repoFiles);

		expect(await loadPloyConfigFile(root, "nope/ploy.yaml")).toBeNull();
	});

	test("readPloyConfigSync defaults to the config named by PLOY_CONFIG", async () => {
		const root = await makeRepo(repoFiles);
		process.env.PLOY_CONFIG = join(root, "deploy/kr/ploy.yaml");
		try {
			expect(readPloyConfigSync(root).db).toEqual({ DB: "instagewe" });
			expect(readPloyConfigSync(root, "ploy.yaml").db).toEqual({
				DB: "inferray",
			});
		} finally {
			delete process.env.PLOY_CONFIG;
		}
	});

	test("readPloyConfigSync resolves extends from a nested directory", async () => {
		const root = await makeRepo(repoFiles);

		expect(readPloyConfigSync(join(root, "deploy/kr"))).toEqual({
			kind: "worker",
			migrations: "../../db",
			db: { DB: "instagewe" },
		});
		expect(readPloyConfigSync(root, "deploy/kr/ploy.yaml").db).toEqual({
			DB: "instagewe",
		});
	});
});
