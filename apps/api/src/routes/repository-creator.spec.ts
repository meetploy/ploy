import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { serve } from "@hono/node-server";
import { OpenAPIHono } from "@hono/zod-openapi";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { createPloyRepository } from "@/services/storage-repository.js";

import {
	db,
	DeploymentStatus,
	eq,
	inArray,
	OrganizationRole,
	OrganizationStatus,
	RepositoryProvider,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { getSourceProvider, localRepoPath } from "@meetploy/source";

import { localGit } from "./local-git.js";
import { projectSource } from "./project-source.js";
import { repositories } from "./repositories.js";
import { storageRepositories } from "./storage-repositories.js";
import { user } from "./user.js";

import type { ServerTypes } from "@/vars.js";
import type { AddressInfo } from "node:net";

vi.mock("@/auth/config.js", () => ({
	apiAuth: { api: { signOut: vi.fn() } },
}));
vi.mock("@/utils/email.js", () => ({ sendEmail: vi.fn() }));

const run = promisify(execFile);

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	const id = c.req.header("x-user");
	const record = id
		? await db.query.user.findFirst({ where: { id } })
		: undefined;
	c.set("user", record ? { ...record, name: record.name ?? "" } : null);
	await next();
});
app.route("/user", user);
app.route("/organizations", storageRepositories);
app.route("/repositories", repositories);
app.route("/projects", projectSource);
app.route("/git", localGit);

describe("a Ploy Git repository outlives its creator", () => {
	const userIds: string[] = [];
	const organizationIds: string[] = [];
	let root: string;
	let server: ReturnType<typeof serve>;
	let creatorId: string;
	let ownerId: string;
	let organizationId: string;

	const request = async (
		userId: string,
		method: string,
		url: string,
		body?: unknown,
	) =>
		await app.request(url, {
			method,
			headers: { "x-user": userId, "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	const deleteAccount = async (userId: string) =>
		await request(userId, "DELETE", "/user/me");
	const row = async (id: string) =>
		await db.query.repository.findFirst({ where: { id } });

	async function createUser(label: string) {
		const id = `rc-${label}-${randomUUID()}`;
		await db.insert(tables.user).values({
			id,
			name: `Name of ${id}`,
			email: `${id}@example.com`,
		});
		userIds.push(id);
		return id;
	}

	async function addMember(
		userId: string,
		role = OrganizationRole.OWNER,
		organization = organizationId,
	) {
		await db
			.insert(tables.userOrganization)
			.values({ userId, organizationId: organization, role });
	}

	async function removeMember(userId: string) {
		await db
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.userId, userId));
	}

	async function createOrganization() {
		const id = `rc-org-${randomUUID()}`;
		await db.insert(tables.organization).values({ id, name: "Creator" });
		organizationIds.push(id);
		return id;
	}

	async function createRepository(userId = creatorId, name = "app") {
		return await createPloyRepository({ organizationId, userId, name });
	}

	async function createProject(repositoryId: string) {
		const id = randomUUID();
		await db.insert(tables.project).values({
			id,
			name: "Creator",
			organizationId,
			repositoryId,
			deploymentUrl: id,
		});
		return id;
	}

	async function push(repositoryId: string) {
		const repository = await row(repositoryId);
		const url = await getSourceProvider(repository!).getAuthenticatedCloneUrl({
			permissions: ["read", "write"],
			ttlSeconds: 60,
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
		await writeFile(path.join(work, "ploy.yaml"), "kind: static\n");
		await git("add", ".");
		await git("commit", "-m", "from a colleague");
		await git("push", url, "main");
		return await git("rev-parse", "HEAD");
	}

	/** Waits until a session of this database waits for a lock of `pid`. */
	async function waitUntilBlockedBy(pid: number) {
		await vi.waitFor(
			async () => {
				const { rows } = await db.execute(
					sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`,
				);
				expect(rows.length).toBeGreaterThan(0);
			},
			{ timeout: 5000, interval: 20 },
		);
	}

	beforeAll(async () => {
		root = await mkdtemp(path.join(tmpdir(), "ploy-git-spec-"));
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
		await vi.waitFor(() => {
			expect(server.address()).toBeTruthy();
		});
		const { port } = server.address() as AddressInfo;
		vi.stubEnv("PLOY_GIT_LOCAL_DIR", root);
		vi.stubEnv("PLOY_GIT_LOCAL_URL", `http://127.0.0.1:${port}/git`);
	});

	beforeEach(async () => {
		creatorId = await createUser("creator");
		ownerId = await createUser("owner");
		organizationId = await createOrganization();
		await addMember(creatorId);
		await addMember(ownerId);
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		server.close();
		await db
			.delete(tables.organization)
			.where(inArray(tables.organization.id, organizationIds));
		await db.delete(tables.user).where(inArray(tables.user.id, userIds));
		await rm(root, { recursive: true, force: true });
	});

	test("the project stays connected, and a push still deploys", async () => {
		const repository = await createRepository();
		const projectId = await createProject(repository.id);

		expect((await deleteAccount(creatorId)).status).toBe(200);

		expect(await row(repository.id)).toMatchObject({
			userId: null,
			organizationId,
			storageRepoId: repository.storageRepoId,
		});
		expect(
			await db.query.project.findFirst({ where: { id: projectId } }),
		).toMatchObject({ repositoryId: repository.id });

		const commitSha = await push(repository.id);

		expect(
			await db.query.deployment.findMany({ where: { projectId } }),
		).toMatchObject([
			{ commitSha, branch: "main", status: DeploymentStatus.PENDING },
		]);
	});

	test("the other members use it with the same rights as before", async () => {
		const viewerId = await createUser("viewer");
		await addMember(viewerId, OrganizationRole.VIEWER);
		const repository = await createRepository();
		const projectId = await createProject(repository.id);
		const path = `/organizations/${organizationId}/repositories`;
		const read = async (userId: string) => {
			const responses = [
				await request(userId, "GET", path),
				await request(userId, "GET", `${path}/${repository.id}`),
				await request(userId, "GET", `${path}/${repository.id}/branches`),
				await request(userId, "GET", `/repositories/${repository.id}`),
				await request(
					userId,
					"GET",
					`/repositories/${repository.id}/installation`,
				),
				await request(
					userId,
					"GET",
					`/repositories/${repository.id}/detected-projects`,
				),
				await request(
					userId,
					"POST",
					`/repositories/${repository.id}/remote-url`,
					{ permissions: ["read"] },
				),
				await request(userId, "GET", `/projects/${projectId}/source`),
			];
			return {
				statuses: responses.map((response) => response.status),
				bodies: await Promise.all(
					responses.map(async (response) => await response.text()),
				),
			};
		};
		const write = async (userId: string) => [
			(
				await request(
					userId,
					"POST",
					`/repositories/${repository.id}/remote-url`,
					{ permissions: ["read", "write"] },
				)
			).status,
			(
				await request(
					userId,
					"PATCH",
					`/repositories/${repository.id}/default-branch`,
					{ defaultBranch: "main" },
				)
			).status,
			(
				await request(userId, "DELETE", `${path}/${repository.id}`, {
					confirm: "DELETE",
				})
			).status,
		];
		const before = [
			(await read(ownerId)).statuses,
			(await read(viewerId)).statuses,
			await write(ownerId),
			await write(viewerId),
		];
		expect(before).toEqual([
			[200, 200, 200, 200, 200, 200, 200, 200],
			[200, 200, 200, 200, 200, 200, 200, 200],
			// The project still uses the repository.
			[200, 200, 409],
			[403, 403, 403],
		]);

		expect((await deleteAccount(creatorId)).status).toBe(200);

		const owner = await read(ownerId);
		const viewer = await read(viewerId);
		expect([
			owner.statuses,
			viewer.statuses,
			await write(ownerId),
			await write(viewerId),
		]).toEqual(before);
		for (const body of [...owner.bodies, ...viewer.bodies]) {
			expect(body).not.toContain(creatorId);
		}
		expect(JSON.parse(owner.bodies[0])).toMatchObject({
			repositories: [{ id: repository.id, userId: null, connected: true }],
		});
	});

	test("nobody outside the organization reaches it", async () => {
		const outsiderId = await createUser("outsider");
		await addMember(
			outsiderId,
			OrganizationRole.OWNER,
			await createOrganization(),
		);
		const formerId = await createUser("former");
		await addMember(formerId);
		const repository = await createRepository();
		const projectId = await createProject(repository.id);
		await removeMember(formerId);

		expect((await deleteAccount(creatorId)).status).toBe(200);

		const own = `/organizations/${organizationId}/repositories`;
		const body = { confirm: "DELETE", defaultBranch: "other" };
		for (const userId of [outsiderId, formerId]) {
			for (const [method, url] of [
				["GET", own],
				["POST", own],
				["GET", `${own}/${repository.id}`],
				["GET", `${own}/${repository.id}/branches`],
				["DELETE", `${own}/${repository.id}`],
				["GET", `/repositories/${repository.id}`],
				["GET", `/repositories/${repository.id}/installation`],
				["GET", `/repositories/${repository.id}/detected-projects`],
				["POST", `/repositories/${repository.id}/remote-url`],
				["PATCH", `/repositories/${repository.id}/default-branch`],
				["GET", `/projects/${projectId}/source`],
			]) {
				const response = await request(
					userId,
					method,
					url,
					method === "GET" ? undefined : { name: "other", ...body },
				);
				expect([403, 404], `${method} ${url}`).toContain(response.status);
			}
			const list = await request(userId, "GET", "/repositories");
			expect(await list.json()).toMatchObject({ repositories: [], total: 0 });
		}
		expect(await row(repository.id)).toMatchObject({
			userId: null,
			defaultBranch: "main",
		});
	});

	test("stays when its creator had left the organization before", async () => {
		const repository = await createRepository();
		const projectId = await createProject(repository.id);
		await removeMember(creatorId);

		expect((await deleteAccount(creatorId)).status).toBe(200);

		expect(await row(repository.id)).toMatchObject({ userId: null });
		expect(
			await db.query.project.findFirst({ where: { id: projectId } }),
		).toMatchObject({ repositoryId: repository.id });
		expect(existsSync(localRepoPath(repository.storageRepoId!))).toBe(true);
	});

	test("stays when it is created while the account is being deleted", async () => {
		let deletion: ReturnType<typeof deleteAccount> | undefined;
		const id = `rc-repository-${randomUUID()}`;
		await db.transaction(async (tx) => {
			const storageRepoId = `${organizationId}/${id}`;
			await tx.insert(tables.repository).values({
				id,
				provider: RepositoryProvider.PLOY,
				name: "app",
				fullName: storageRepoId,
				url: `https://git.invalid/${id}`,
				cloneUrl: `https://git.invalid/${id}.git`,
				userId: creatorId,
				organizationId,
				storageRepoId,
			});
			const { rows } = await tx.execute<{ pid: number }>(
				sql`SELECT pg_backend_pid() AS pid`,
			);
			deletion = deleteAccount(creatorId);
			await waitUntilBlockedBy(rows[0].pid);
		});

		expect((await deletion)?.status).toBe(200);
		expect(await row(id)).toMatchObject({ userId: null, organizationId });
	});

	test("leaves no files behind when the account is already gone", async () => {
		expect((await deleteAccount(creatorId)).status).toBe(200);

		await expect(createRepository(creatorId, "late")).rejects.toThrow();

		expect(existsSync(localRepoPath(`${organizationId}/late`))).toBe(false);
	});

	test("goes with its creator when the organization is deleted too", async () => {
		const colleagues = await createRepository(ownerId, "colleague");
		const repository = await createRepository();
		const projectId = await createProject(repository.id);
		await removeMember(ownerId);

		expect((await deleteAccount(creatorId)).status).toBe(200);

		expect(
			await db.query.organization.findFirst({
				where: { id: { eq: organizationId } },
			}),
		).toMatchObject({ status: OrganizationStatus.DELETED });
		expect(await row(repository.id)).toBeUndefined();
		expect(await row(colleagues.id)).toMatchObject({ userId: ownerId });
		expect(
			await db.query.project.findFirst({ where: { id: projectId } }),
		).toMatchObject({ repositoryId: null });
	});

	test("nothing in the row or the log names the deleted person", async () => {
		const repository = await createRepository();
		const lines: unknown[] = [];
		for (const level of ["debug", "info", "warn", "error"] as const) {
			vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
				lines.push(args);
			});
		}
		try {
			expect((await deleteAccount(creatorId)).status).toBe(200);
			await push(repository.id);
		} finally {
			vi.restoreAllMocks();
		}

		expect(lines.length).toBeGreaterThan(0);
		// The id is part of the name and the email address.
		expect(JSON.stringify(lines)).not.toContain(creatorId);
		expect(JSON.stringify(await row(repository.id))).not.toContain(creatorId);
	});
});
