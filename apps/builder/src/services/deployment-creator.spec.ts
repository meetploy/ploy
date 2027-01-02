import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	DeploymentStatus,
	eq,
	ProjectKind,
	RepositoryProvider,
	tables,
} from "@meetploy/db";
import {
	getPloyGitBackend,
	handleLocalGitRequest,
	localRepoPath,
} from "@meetploy/source";

import { processDeploymentJob } from "./deployment-processor.js";

import type { AddressInfo } from "node:net";

const run = promisify(execFile);
const uploads = new Map<string, string>();

/** Ploy Git and the deployment storage. */
const server = createServer((request, response) => {
	const chunks: Buffer[] = [];
	request.on("data", (chunk: Buffer) => chunks.push(chunk));
	request.on("end", () => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const body = Buffer.concat(chunks);
		const prefix = url.searchParams.get("prefix");
		if (prefix !== null) {
			const keys = [...uploads.keys()]
				.map((key) => key.slice("/test/".length))
				.filter((key) => key.startsWith(prefix));
			const entries = new Set(
				keys.map((key) => /^[^/]+\/?/.exec(key.slice(prefix.length))?.[0]),
			);
			response.setHeader("Content-Type", "application/xml");
			response.end(
				`<ListBucketResult>${[...entries]
					.map((entry) =>
						entry?.endsWith("/")
							? `<CommonPrefixes><Prefix>${prefix}${entry}</Prefix></CommonPrefixes>`
							: `<Contents><Key>${prefix}${entry}</Key></Contents>`,
					)
					.join("")}</ListBucketResult>`,
			);
			return;
		}
		if (!url.pathname.startsWith("/git/")) {
			uploads.set(
				url.pathname,
				request.headers["content-encoding"]?.includes("gzip")
					? gunzipSync(body).toString()
					: body.toString(),
			);
			response.end();
			return;
		}
		const headers = new Headers();
		for (const [name, value] of Object.entries(request.headers)) {
			headers.set(name, String(value));
		}
		void handleLocalGitRequest(
			new Request(url, {
				method: request.method,
				headers,
				body: request.method === "POST" ? body : undefined,
			}),
			url.pathname.slice("/git".length),
			async () => {},
		).then(async (answer) => {
			response.writeHead(answer.status, Object.fromEntries(answer.headers));
			response.end(Buffer.from(await answer.arrayBuffer()));
		});
	});
});

describe("deploying from a Ploy Git repository without a creator", () => {
	const organizationId = `dc-org-${randomUUID()}`;
	const storageRepoId = `${organizationId}/app`;
	let root: string;

	beforeAll(async () => {
		root = await mkdtemp(path.join(tmpdir(), "ploy-git-spec-"));
		server.listen(0, "127.0.0.1");
		await vi.waitFor(() => {
			expect(server.listening).toBe(true);
		});
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		vi.stubEnv("PLOY_GIT_LOCAL_DIR", path.join(root, "git"));
		vi.stubEnv("PLOY_GIT_LOCAL_URL", `${origin}/git`);
		vi.stubEnv("BUILD_DIR", path.join(root, "build"));
		vi.stubEnv("BUILD_EXECUTOR", "local");
		vi.stubEnv("S3_ENDPOINT", origin);
		vi.stubEnv("S3_ACCESS_KEY_ID", "test");
		vi.stubEnv("S3_SECRET_ACCESS_KEY", "test");
		vi.stubEnv("S3_BUCKET", "test");
		await db
			.insert(tables.organization)
			.values({ id: organizationId, name: "No creator" });
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		server.close();
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		await rm(root, { recursive: true, force: true });
	});

	test("clones, builds and uploads a static preview without changing production until the main build", async () => {
		await getPloyGitBackend().createRepo(storageRepoId, {
			defaultBranch: "main",
		});
		const work = await mkdtemp(path.join(root, "work-"));
		const git = async (...args: string[]) =>
			(
				await run(
					"git",
					["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
					{ cwd: work },
				)
			).stdout.trim();
		await git("init", "--initial-branch=main");
		await writeFile(
			path.join(work, "ploy.yaml"),
			"kind: static\nbuild: mkdir out && cp index.html out/\nout: out\n",
		);
		await writeFile(path.join(work, "index.html"), "<h1>still here</h1>");
		await writeFile(
			path.join(work, "package.json"),
			JSON.stringify({ name: "app", version: "1.0.0", private: true }),
		);
		await git("add", ".");
		await git("commit", "-m", "first");
		await git(
			"push",
			localRepoPath(storageRepoId),
			"main",
			"HEAD:refs/heads/preview",
		);
		const commitSha = await git("rev-parse", "HEAD");

		const cloneUrl = getPloyGitBackend().cloneUrl(storageRepoId);
		const [repository] = await db
			.insert(tables.repository)
			.values({
				provider: RepositoryProvider.PLOY,
				name: "app",
				fullName: storageRepoId,
				url: cloneUrl,
				cloneUrl,
				userId: null,
				organizationId,
				storageRepoId,
			})
			.returning();
		const projectId = randomUUID();
		await db.insert(tables.project).values({
			id: projectId,
			name: "No creator",
			organizationId,
			repositoryId: repository.id,
			deploymentUrl: projectId,
			kind: ProjectKind.DYNAMIC,
		});
		const [legacy] = await db
			.insert(tables.deployment)
			.values({
				projectId,
				commitSha: "0".repeat(40),
				branch: "main",
				sanitizedBranch: "main",
				status: DeploymentStatus.SUCCESS,
				url: `${projectId}--legacy`,
			})
			.returning();
		uploads.set(`/test/sites/${projectId}/${legacy.id}/worker.js`, "");
		for (const branch of ["preview", "main"]) {
			if (branch === "main") {
				// Switched in the dashboard, so this build does not change the kind.
				await db
					.update(tables.project)
					.set({ kind: ProjectKind.STATIC })
					.where(eq(tables.project.id, projectId));
			}
			const [deployment] = await db
				.insert(tables.deployment)
				.values({
					projectId,
					commitSha,
					branch,
					sanitizedBranch: branch,
					status: DeploymentStatus.PENDING,
					url: `${projectId}--${branch}`,
					startedAt: new Date(),
				})
				.returning();

			await processDeploymentJob({
				repositoryId: repository.id,
				commitSha,
				deploymentId: deployment.id,
			});

			expect(
				await db.query.deployment.findFirst({ where: { id: deployment.id } }),
			).toMatchObject({
				status: DeploymentStatus.SUCCESS,
				errorMessage: null,
				kind: ProjectKind.STATIC,
			});
			expect(
				await db.query.project.findFirst({ where: { id: projectId } }),
			).toMatchObject(
				branch === "preview"
					? { kind: ProjectKind.DYNAMIC, latestDeploymentId: null }
					: { kind: ProjectKind.STATIC, latestDeploymentId: deployment.id },
			);
			expect(
				await db.query.deployment.findFirst({ where: { id: legacy.id } }),
			).toMatchObject({
				kind: branch === "preview" ? null : ProjectKind.DYNAMIC,
			});
		}
		expect([...uploads.values()]).toContainEqual(
			expect.stringContaining("still here"),
		);
	}, 60_000);
});
