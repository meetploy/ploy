import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
	applyWorkspaceMigrations,
	initializeDatabases,
	type WorkspaceProject,
} from "./sqlite.js";

describe("applyWorkspaceMigrations", () => {
	let workspaceRoot: string;
	const tmpDirs: string[] = [];

	async function makeProjectDir(
		name: string,
		opts: {
			dbBinding?: string;
			resourceName?: string;
			migration?: string;
		} = {},
	): Promise<WorkspaceProject> {
		const dir = join(workspaceRoot, name);
		await mkdir(dir, { recursive: true });
		if (opts.migration) {
			await mkdir(join(dir, "migrations", opts.dbBinding ?? "DB"), {
				recursive: true,
			});
			await writeFile(
				join(dir, "migrations", opts.dbBinding ?? "DB", "0001_init.sql"),
				opts.migration,
				"utf-8",
			);
		}
		return {
			name,
			dir,
			config: {
				kind: "worker",
				db: opts.dbBinding
					? { [opts.dbBinding]: opts.resourceName ?? "default" }
					: undefined,
			},
		};
	}

	beforeEach(async () => {
		workspaceRoot = await mkdtemp(join(tmpdir(), "ploy-workspace-mig-"));
		tmpDirs.push(workspaceRoot);
	});

	afterEach(async () => {
		await Promise.all(
			tmpDirs.splice(0).map((d) => rm(d, { force: true, recursive: true })),
		);
	});

	test("applies a single project's migrations against the shared DB", async () => {
		const project = await makeProjectDir("api", {
			dbBinding: "DB",
			resourceName: "default",
			migration: "CREATE TABLE users (id TEXT PRIMARY KEY);",
		});

		const dbManager = initializeDatabases(workspaceRoot, workspaceRoot);
		try {
			applyWorkspaceMigrations([project], dbManager);

			const db = dbManager.getDatabase("default");
			const tables = db
				.prepare(
					`SELECT name FROM sqlite_master WHERE type='table' AND name='users'`,
				)
				.all() as Array<{ name: string }>;
			expect(tables).toHaveLength(1);
		} finally {
			dbManager.close();
		}
	});

	test("two projects sharing a resource without migrations is fine", async () => {
		const api = await makeProjectDir("api", {
			dbBinding: "DB",
			resourceName: "default",
			migration: "CREATE TABLE users (id TEXT PRIMARY KEY);",
		});
		const web = await makeProjectDir("web", {
			dbBinding: "DB",
			resourceName: "default",
		});

		const dbManager = initializeDatabases(workspaceRoot, workspaceRoot);
		try {
			expect(() =>
				applyWorkspaceMigrations([api, web], dbManager),
			).not.toThrow();
		} finally {
			dbManager.close();
		}
	});

	test("throws when two projects own migrations for the same resource", async () => {
		const api = await makeProjectDir("api", {
			dbBinding: "DB",
			resourceName: "default",
			migration: "CREATE TABLE users (id TEXT);",
		});
		const web = await makeProjectDir("web", {
			dbBinding: "DB",
			resourceName: "default",
			migration: "CREATE TABLE posts (id TEXT);",
		});

		const dbManager = initializeDatabases(workspaceRoot, workspaceRoot);
		try {
			expect(() => applyWorkspaceMigrations([api, web], dbManager)).toThrow(
				/Migrations conflict.*'api'.*'web'.*'default'/,
			);
		} finally {
			dbManager.close();
		}
	});
});
