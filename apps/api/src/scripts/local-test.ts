/* eslint-disable no-console */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { serve } from "@hono/node-server";

import { redisClient } from "@/auth/config.js";
import { app } from "@/index.js";

import { closeRedisClient } from "@meetploy/cache";
import {
	closeDatabase,
	db,
	eq,
	RepositoryProvider,
	tables,
} from "@meetploy/db";
import { assertLocalSeedEnvironment } from "@meetploy/db/seed-environment";
import {
	getPloyGitBackend,
	isRepoAlreadyExistsError,
	localRepoPath,
} from "@meetploy/source";

const exec = promisify(execFile);
const repoId = "test-org-id/sample-project";
const apiUrl = process.env.API_URL ?? "http://localhost:4002";
const uiUrl = process.env.UI_URL ?? "http://localhost:3002";

async function close(): Promise<void> {
	await redisClient.quit();
	closeRedisClient();
	await closeDatabase();
}

async function seedRepository(): Promise<void> {
	const backend = getPloyGitBackend();
	assert.equal(
		backend.kind,
		"local",
		"Local fixtures must never contact hosted code storage",
	);
	try {
		await backend.createRepo(repoId, { defaultBranch: "main" });
	} catch (error) {
		if (!isRepoAlreadyExistsError(error)) {
			throw error;
		}
	}
	if (
		(await backend.listCommits(repoId, { branch: "main", limit: 1 })).length ===
		0
	) {
		const dir = await mkdtemp(join(tmpdir(), "ploy-local-fixture-"));
		try {
			await writeFile(
				join(dir, "index.html"),
				"<!doctype html><html><title>Local Ploy fixture</title><h1>Local Ploy fixture</h1></html>\n",
			);
			await writeFile(
				join(dir, "ploy.yaml"),
				"kind: static\nname: sample-project\nout: .\n",
			);
			await exec("git", ["init", "-b", "main", dir]);
			await exec("git", ["-C", dir, "add", "index.html", "ploy.yaml"]);
			await exec("git", [
				"-C",
				dir,
				"-c",
				"user.name=Local Test",
				"-c",
				"user.email=local@example.test",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-m",
				"Local sample project",
			]);
			await exec("git", ["-C", dir, "push", localRepoPath(repoId), "main"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
	const values = {
		provider: RepositoryProvider.PLOY,
		githubId: null,
		githubInstallationId: null,
		name: "sample-project",
		fullName: repoId,
		organizationId: "test-org-id",
		storageRepoId: repoId,
		userId: "test-user-id",
		url: backend.cloneUrl(repoId),
		cloneUrl: backend.cloneUrl(repoId),
		sshUrl: null,
		syncEnabled: false,
	};
	await db
		.insert(tables.repository)
		.values({ id: "test-repo-id", ...values })
		.onConflictDoUpdate({ target: tables.repository.id, set: values });
	await db
		.update(tables.project)
		.set({ repositoryId: "test-repo-id", ployConfigPath: "ploy.yaml" })
		.where(eq(tables.project.id, "test-project-id"));
	console.log(
		`Ploy Git fixture: ${backend.cloneUrl(repoId)} (no GitHub or hosted storage credentials)`,
	);
}

async function invite(printLink = true): Promise<string> {
	const code = `local-${randomBytes(12).toString("hex")}`;
	await db.insert(tables.inviteCode).values({ code });
	if (printLink) {
		console.log(`Fresh one-use signup link: ${uiUrl}/signup?code=${code}`);
	}
	return code;
}

async function check(): Promise<void> {
	const request = (
		path: string,
		body: object,
		headers: Record<string, string> = {},
	) =>
		fetch(`${apiUrl}${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: uiUrl,
				"x-forwarded-for": [...randomBytes(4)].join("."),
				...headers,
			},
			body: JSON.stringify(body),
		});
	const login = await request("/auth/sign-in/email", {
		email: "admin@example.com",
		password: "ploy-local-password",
	});
	assert.equal(login.status, 200, "Seeded email/password login failed");
	const cookie = login.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");
	assert.ok(cookie, "Login must set a session cookie");
	const me = await fetch(`${apiUrl}/user/me`, { headers: { cookie } });
	assert.equal(me.status, 200);
	const profile = (await me.json()) as {
		user: { hasOrganization: boolean; hasGitHubAccount: boolean };
	};
	assert.equal(profile.user.hasOrganization, true);
	assert.equal(profile.user.hasGitHubAccount, false);
	const signup = {
		email: `local-${randomBytes(6).toString("hex")}@example.test`,
		name: "Local signup check",
		password: "ploy-local-password",
	};
	assert.equal(
		(await request("/auth/sign-up/email", signup)).status,
		403,
		"Signup without an invite must still be blocked",
	);
	const code = await invite(false);
	const created = await request("/auth/sign-up/email", signup, {
		cookie: `ploy_invite_code=${code}`,
	});
	assert.equal(created.status, 200, "Signup with a fresh invite failed");
	const createdUser = await db.query.user.findFirst({
		where: { email: signup.email },
	});
	assert.equal(createdUser?.emailVerified, true);
	assert.ok(
		await db.query.userOrganization.findFirst({
			where: { userId: createdUser.id },
		}),
	);
	assert.equal(
		(
			await request(
				"/auth/sign-up/email",
				{ ...signup, email: `other-${signup.email}` },
				{ cookie: `ploy_invite_code=${code}` },
			)
		).status,
		403,
		"Invites must remain one-use",
	);
	const backend = getPloyGitBackend();
	assert.equal(backend.kind, "local");
	assert.match(
		(await backend.readFile(repoId, "index.html", "main")) ?? "",
		/Local Ploy fixture/,
	);
	const remote = await backend.getRemoteUrl(repoId, {
		permissions: ["read"],
		ttlSeconds: 60,
	});
	const { stdout } = await exec("git", [
		"ls-remote",
		remote,
		"refs/heads/main",
	]).catch(() => {
		throw new Error("Local Ploy Git HTTP check failed");
	});
	assert.match(
		stdout,
		/refs\/heads\/main/,
		"Ploy Git must be accessible through the local API",
	);
	const ui = await fetch(`${uiUrl}/login`);
	assert.equal(ui.status, 200, "UI login page must load");
	console.log(
		"PASS: seeded login, session, organization, fresh signup, one-use invites, Ploy Git source, and UI login page",
	);
}

async function main(): Promise<void> {
	assertLocalSeedEnvironment();
	assert.ok(
		process.env.PLOY_GIT_LOCAL_DIR,
		"Run through pnpm local:* to configure isolated services",
	);
	if (process.argv[2] === "serve") {
		const server = serve({
			hostname: "127.0.0.1",
			port: Number(process.env.PORT ?? 4002),
			fetch: app.fetch,
		});
		const stop = () =>
			server.close(() => {
				void close().then(() => process.exit(0));
			});
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		console.log(`Local API: ${apiUrl}`);
		return;
	}
	try {
		switch (process.argv[2]) {
			case "seed":
				await seedRepository();
				break;
			case "invite":
				await invite();
				break;
			case "check":
				await check();
				break;
			default:
				throw new Error("Expected seed, invite, check, or serve");
		}
	} finally {
		await close();
	}
}

void main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
