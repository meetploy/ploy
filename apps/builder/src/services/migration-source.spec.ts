import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
	assertRegularMigrationFiles,
	checkoutVerifiedCommit,
	resolveCheckoutMigrations,
} from "./migration-source.js";

const gitEnv = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		env: gitEnv,
		encoding: "utf8",
	}).trim();
}

async function write(root: string, path: string, content: string) {
	await mkdir(dirname(join(root, path)), { recursive: true });
	await writeFile(join(root, path), content);
}

describe("migration source", () => {
	let root: string;
	let work: string;
	let remote: string;
	let cloneUrl: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "ploy-migration-source-"));
		work = join(root, "work");
		remote = join(root, "remote.git");
		await mkdir(work);
		git(root, "init", "-q", "--bare", remote);
		git(remote, "config", "uploadpack.allowFilter", "true");
		git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
		git(work, "init", "-q", "-b", "main");
		git(work, "remote", "add", "origin", remote);
		cloneUrl = `file://${remote}`;
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	async function commit(files: Record<string, string>, branch = "main") {
		for (const [path, content] of Object.entries(files)) {
			await write(work, path, content);
		}
		git(work, "add", "-A");
		git(work, "commit", "-q", "-m", "change");
		git(work, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
		return git(work, "rev-parse", "HEAD");
	}

	test("checks out only config and migration files of a production commit", async () => {
		const sha = await commit({
			"apps/web/ploy.yaml": "kind: dynamic\nmigrations: ../../db/migrations\n",
			"db/migrations/001_init.sql": "CREATE TABLE a(id INTEGER);",
			"apps/web/src/index.ts": "export default {}",
			"package.json": '{"scripts":{"postinstall":"evil"}}',
		});
		await commit({ "db/migrations/002_next.sql": "SELECT 2;" });

		const checkout = await checkoutVerifiedCommit({
			cloneUrl,
			token: null,
			branch: "main",
			commitSha: sha,
			baseDir: root,
		});
		try {
			const location = await resolveCheckoutMigrations(checkout.dir, {
				ployConfigPath: "apps/web/ploy.yaml",
			});
			expect(location.migrationsDir).toBe(join(checkout.dir, "db/migrations"));
			expect(
				await readFile(join(location.migrationsDir, "001_init.sql"), "utf8"),
			).toBe("CREATE TABLE a(id INTEGER);");
			// The later commit is not part of this deployment.
			await expect(
				readFile(join(location.migrationsDir, "002_next.sql")),
			).rejects.toThrow();
			// Source files and package manifests are never materialized.
			await expect(
				readFile(join(checkout.dir, "apps/web/src/index.ts")),
			).rejects.toThrow();
			await expect(
				readFile(join(checkout.dir, "package.json")),
			).rejects.toThrow();
			await assertRegularMigrationFiles(
				checkout.dir,
				sha,
				location.migrationsDir,
			);
		} finally {
			await checkout.dispose();
		}
	});

	test("refuses commits that are not on the production branch", async () => {
		await commit({ "migrations/001.sql": "SELECT 1;" });
		const feature = await commit(
			{ "migrations/002.sql": "DROP TABLE users;" },
			"feature",
		);
		git(work, "reset", "-q", "--hard", "HEAD~1");

		await expect(
			checkoutVerifiedCommit({
				cloneUrl,
				token: null,
				branch: "main",
				commitSha: feature,
				baseDir: root,
			}),
		).rejects.toThrow("is not on the production branch main");
	});

	test("refuses unknown commits", async () => {
		await commit({ "migrations/001.sql": "SELECT 1;" });
		await expect(
			checkoutVerifiedCommit({
				cloneUrl,
				token: null,
				branch: "main",
				commitSha: "f".repeat(40),
				baseDir: root,
			}),
		).rejects.toThrow();
	});

	test("rejects symlinked migrations", async () => {
		await write(work, "secrets/creds.sql", "SELECT 'secret';");
		await mkdir(join(work, "migrations"), { recursive: true });
		await symlink("../secrets/creds.sql", join(work, "migrations/001.sql"));
		const sha = await commit({ "ploy.yaml": "kind: dynamic\n" });

		const checkout = await checkoutVerifiedCommit({
			cloneUrl,
			token: null,
			branch: "main",
			commitSha: sha,
			baseDir: root,
		});
		try {
			const location = await resolveCheckoutMigrations(checkout.dir, {});
			await expect(
				assertRegularMigrationFiles(checkout.dir, sha, location.migrationsDir),
			).rejects.toThrow("Migrations must be regular files");
		} finally {
			await checkout.dispose();
		}
	});

	test("rejects migrations paths outside the repository", async () => {
		const sha = await commit({
			"ploy.yaml": "kind: dynamic\nmigrations: ../outside\n",
		});
		const checkout = await checkoutVerifiedCommit({
			cloneUrl,
			token: null,
			branch: "main",
			commitSha: sha,
			baseDir: root,
		});
		try {
			await expect(resolveCheckoutMigrations(checkout.dir, {})).rejects.toThrow(
				"resolves outside the repository",
			);
		} finally {
			await checkout.dispose();
		}
	});

	test("rejects malformed inputs before running git", async () => {
		await expect(
			checkoutVerifiedCommit({
				cloneUrl,
				token: null,
				branch: "main",
				commitSha: "HEAD",
			}),
		).rejects.toThrow("Invalid commit SHA");
		await expect(
			checkoutVerifiedCommit({
				cloneUrl,
				token: null,
				branch: "--upload-pack=evil",
				commitSha: "a".repeat(40),
			}),
		).rejects.toThrow("Invalid production branch");
	});
});
