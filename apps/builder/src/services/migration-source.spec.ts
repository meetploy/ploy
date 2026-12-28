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

function repositoryProvenanceTests() {
	let root: string;
	let work: string;
	let remote: string;
	let cloneUrl: string;
	let sha: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "ploy-deploy-source-"));
		work = join(root, "work");
		remote = join(root, "remote.git");
		await mkdir(work);
		git(root, "init", "-q", "--bare", remote);
		git(remote, "config", "uploadpack.allowFilter", "true");
		// Match GitHub's supported tree-filter depth over the file:// transport.
		git(remote, "config", "uploadpackfilter.tree.maxDepth", "0");
		// Serving an arbitrary SHA must not establish repository provenance.
		git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
		git(work, "init", "-q", "-b", "main");
		git(work, "remote", "add", "origin", remote);
		await write(work, "migrations/001.sql", "SELECT 1;");
		git(work, "add", ".");
		git(work, "commit", "-q", "-m", "synthetic source");
		git(work, "push", "-q", "origin", "main");
		sha = git(work, "rev-parse", "HEAD");
		cloneUrl = `file://${remote}`;
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});
	function checkout(commitSha = sha, branch = "manual") {
		return checkoutVerifiedCommit({
			cloneUrl,
			token: null,
			branch,
			commitSha,
			verification: "repository",
			baseDir: root,
		});
	}
	async function expectCheckout(commitSha = sha, branch = "manual") {
		const verified = await checkout(commitSha, branch);
		try {
			expect(git(verified.dir, "rev-parse", "HEAD")).toBe(commitSha);
			expect(
				await readFile(join(verified.dir, "migrations/001.sql"), "utf8"),
			).toBe("SELECT 1;");
		} finally {
			await verified.dispose();
		}
	}
	test("verifies a historical SHA without inventing a manual branch", async () => {
		await write(work, "migrations/002.sql", "SELECT 2;");
		git(work, "add", ".");
		git(work, "commit", "-q", "-m", "later main commit");
		git(work, "push", "-q", "origin", "main");
		await expectCheckout();
	});
	test.each(["main", "manual", "feature/nested"])(
		"verifies an actual repository branch %s",
		async (branch) => {
			git(work, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
			await expectCheckout(sha, branch);
		},
	);
	test.each([false, true])(
		"verifies a tag-only commit (annotated: %s)",
		async (annotated) => {
			await write(work, "migrations/002.sql", "SELECT 2;");
			git(work, "add", ".");
			git(work, "commit", "-q", "-m", "tag-only commit");
			const tagged = git(work, "rev-parse", "HEAD");
			git(work, "tag", ...(annotated ? ["-a", "-m", "release"] : []), "v1");
			git(work, "push", "-q", "origin", "refs/tags/v1");
			await expectCheckout(tagged, "v1");
			if (annotated) {
				await expect(
					checkout(git(work, "rev-parse", "refs/tags/v1"), "v1"),
				).rejects.toThrow();
			}
		},
	);
	test.each([
		"--upload-pack=evil",
		"main:refs/heads/evil",
		"$(touch injected)",
	])("never treats display label %s as a Git ref or command", async (label) => {
		await expectCheckout(sha, label);
		expect(
			git(remote, "for-each-ref", "--format=%(refname)", "refs/heads/"),
		).toBe("refs/heads/main");
	});
	test("refuses unknown and malformed commits", async () => {
		await expect(checkout("f".repeat(40))).rejects.toThrow();
		await expect(checkout("HEAD;echo injected")).rejects.toThrow(
			"Invalid commit SHA",
		);
	});
	test("refuses fork/PR-only commits even when the remote serves their SHA", async () => {
		await write(work, "migrations/002.sql", "DROP TABLE users;");
		git(work, "add", ".");
		git(work, "commit", "-q", "-m", "fork-only source");
		const forkSha = git(work, "rev-parse", "HEAD");
		git(work, "push", "-q", "origin", "HEAD:refs/pull/1/head");
		await expect(checkout(forkSha, "feature")).rejects.toThrow(
			"not reachable from repository branches or tags",
		);
	});
	test("keeps production migration verification branch-specific", async () => {
		await write(work, "migrations/002.sql", "SELECT 2;");
		git(work, "add", ".");
		git(work, "commit", "-q", "-m", "feature source");
		const feature = git(work, "rev-parse", "HEAD");
		git(work, "push", "-q", "origin", "HEAD:refs/heads/feature");
		await expectCheckout(feature, "feature");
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
	test.each(["main:refs/heads/evil", "main*", "../main", "main\nother"])(
		"rejects unsafe authoritative branch %s",
		async (branch) => {
			await expect(
				checkoutVerifiedCommit({
					cloneUrl,
					token: null,
					branch,
					commitSha: sha,
					baseDir: root,
				}),
			).rejects.toThrow("Invalid production branch");
		},
	);
	test("does not let a tag with the production branch label bypass ancestry", async () => {
		await write(work, "migrations/002.sql", "SELECT 2;");
		git(work, "add", ".");
		git(work, "commit", "-q", "-m", "tag source not on main");
		const tagged = git(work, "rev-parse", "HEAD");
		git(work, "tag", "main");
		git(work, "push", "-q", "origin", "refs/tags/main");
		await expect(
			checkoutVerifiedCommit({
				cloneUrl,
				token: null,
				branch: "main",
				verification: "branch",
				commitSha: tagged,
				baseDir: root,
			}),
		).rejects.toThrow("is not on the production branch main");
	});
	test.each(["blob", "tree"])(
		"ignores non-commit %s tags without trusting their object IDs",
		async (type) => {
			const object = git(
				work,
				"rev-parse",
				type === "blob" ? "HEAD:migrations/001.sql" : "HEAD^{tree}",
			);
			git(work, "tag", "noncommit", object);
			git(work, "push", "-q", "origin", "refs/tags/noncommit");
			await expectCheckout();
			await expect(checkout(object, "noncommit")).rejects.toThrow(
				"Invalid repository commit",
			);
		},
	);
	test("verifies historical commits reachable only through tag history", async () => {
		await write(work, "migrations/002.sql", "SELECT 2;");
		git(work, "add", ".");
		git(work, "commit", "-q", "-m", "tag history ancestor");
		const ancestor = git(work, "rev-parse", "HEAD");
		await write(work, "migrations/003.sql", "SELECT 3;");
		git(work, "add", ".");
		git(work, "commit", "-q", "-m", "tag history tip");
		git(work, "tag", "-a", "v2", "-m", "release");
		git(work, "push", "-q", "origin", "refs/tags/v2");
		await expectCheckout(ancestor);
	});
}

describe("deployment repository provenance", repositoryProvenanceTests);
