import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	createLocalGitBackend,
	handleLocalGitRequest,
	signLocalGitToken,
	verifyLocalGitToken,
} from "./local-git.js";

describe("local git tokens", () => {
	test("verifies repository, permission and signature", () => {
		const token = signLocalGitToken("org1/app", ["read"], 60);
		expect(verifyLocalGitToken(token, "org1/app", "read")).toBe(true);
		expect(verifyLocalGitToken(token, "org1/app", "write")).toBe(false);
		expect(verifyLocalGitToken(token, "org1/other", "read")).toBe(false);
		expect(verifyLocalGitToken(`${token}x`, "org1/app", "read")).toBe(false);
	});

	test("rejects expired tokens", () => {
		const token = signLocalGitToken("org1/app", ["read"], -1);
		expect(verifyLocalGitToken(token, "org1/app", "read")).toBe(false);
	});
});

describe("local git backend", () => {
	let root: string;
	let work: string;

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "ploy-git-root-"));
		work = await mkdtemp(join(tmpdir(), "ploy-git-work-"));
		vi.stubEnv("PLOY_GIT_LOCAL_DIR", root);
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
		await rm(work, { recursive: true, force: true });
	});

	test("creates repositories and reads pushed content", async () => {
		const backend = createLocalGitBackend();
		await backend.createRepo("org1/app", { defaultBranch: "main" });
		await expect(
			backend.createRepo("org1/app", { defaultBranch: "main" }),
		).rejects.toThrow(/already exists/);
		await expect(
			backend.listCommits("org1/app", { branch: "main", limit: 1 }),
		).resolves.toEqual([]);

		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: work,
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "t",
					GIT_AUTHOR_EMAIL: "t@example.com",
					GIT_COMMITTER_NAME: "t",
					GIT_COMMITTER_EMAIL: "t@example.com",
				},
			})
				.toString()
				.trim();
		git("init", "--initial-branch=main");
		await writeFile(join(work, "ploy.yaml"), "kind: worker\n");
		git("add", ".");
		git("commit", "-m", "first commit");
		git("push", join(root, "org1/app.git"), "main");
		const sha = git("rev-parse", "HEAD");

		await expect(
			backend.listCommits("org1/app", { branch: "main", limit: 1 }),
		).resolves.toEqual([{ sha, message: "first commit" }]);
		await expect(backend.getCommit("org1/app", sha)).resolves.toEqual({
			sha,
			message: "first commit",
		});
		await expect(backend.listBranches("org1/app")).resolves.toEqual([
			{ name: "main", headSha: sha },
		]);
		await expect(backend.listFiles("org1/app", "main")).resolves.toEqual([
			"ploy.yaml",
		]);
		await expect(
			backend.readFile("org1/app", "ploy.yaml", "main"),
		).resolves.toBe("kind: worker\n");
		await expect(
			backend.readFile("org1/app", "missing.txt", "main"),
		).resolves.toBeNull();
	});

	test("requires a valid token to serve smart HTTP", async () => {
		const onPush = vi.fn(async () => {});
		const anonymous = await handleLocalGitRequest(
			new Request(
				"http://localhost/git/org1/app.git/info/refs?service=git-upload-pack",
			),
			"/org1/app.git/info/refs",
			onPush,
		);
		expect(anonymous.status).toBe(401);

		const readOnly = signLocalGitToken("org1/app", ["read"], 60);
		const authorization = `Basic ${Buffer.from(`t:${readOnly}`).toString("base64")}`;
		const refs = await handleLocalGitRequest(
			new Request(
				"http://localhost/git/org1/app.git/info/refs?service=git-upload-pack",
				{ headers: { authorization } },
			),
			"/org1/app.git/info/refs",
			onPush,
		);
		expect(refs.status).toBe(200);
		expect(refs.headers.get("content-type")).toBe(
			"application/x-git-upload-pack-advertisement",
		);

		const pushDenied = await handleLocalGitRequest(
			new Request(
				"http://localhost/git/org1/app.git/info/refs?service=git-receive-pack",
				{ headers: { authorization } },
			),
			"/org1/app.git/info/refs",
			onPush,
		);
		expect(pushDenied.status).toBe(401);

		const disguisedPush = await handleLocalGitRequest(
			new Request(
				"http://localhost/git/org1/app.git/git-receive-pack?service=git-upload-pack",
				{ method: "POST", headers: { authorization } },
			),
			"/org1/app.git/git-receive-pack",
			onPush,
		);
		expect(disguisedPush.status).toBe(401);
	});
});
