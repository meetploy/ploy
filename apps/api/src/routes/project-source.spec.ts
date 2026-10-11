import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	eq,
	OrganizationRole,
	RepositoryProvider,
	SourceMigrationKind,
	SourceMigrationStatus,
	tables,
} from "@meetploy/db";

import { projectSource } from "./project-source.js";

import type { ServerTypes } from "@/vars.js";

const key = randomUUID().slice(0, 8);
const ownerId = `ps-owner-${key}`;
const developerId = `ps-dev-${key}`;
const organizationId = `ps-org-${key}`;
let projectId: string;
let gitRoot: string;

let currentUser = ownerId;
const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: currentUser } as ServerTypes["Variables"]["user"]);
	await next();
});
app.route("/projects", projectSource);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

async function move(path: string, body: unknown) {
	return await app.request(`/projects/${projectId}/source/${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

beforeAll(async () => {
	gitRoot = await mkdtemp(join(tmpdir(), "ploy-source-spec-"));
	vi.stubEnv("PLOY_GIT_LOCAL_DIR", gitRoot);
	vi.stubEnv("PIERRE_ORG", "");

	for (const id of [ownerId, developerId]) {
		await db.insert(tables.user).values({
			id,
			name: id,
			email: `${id}@example.com`,
			emailVerified: true,
		});
	}
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Source Org" });
	await db.insert(tables.userOrganization).values([
		{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
		{ userId: developerId, organizationId, role: OrganizationRole.DEVELOPER },
	]);
	const [repository] = await db
		.insert(tables.repository)
		.values({
			provider: RepositoryProvider.GITHUB,
			githubId: Math.floor(Math.random() * 1_000_000_000),
			name: "app",
			fullName: "acme/app",
			url: "https://github.com/acme/app",
			cloneUrl: "https://github.com/acme/app.git",
			userId: ownerId,
		})
		.returning();
	const [project] = await db
		.insert(tables.project)
		.values({
			name: `source-app-${key}`,
			organizationId,
			repositoryId: repository.id,
			deploymentUrl: `source-app-${key}`,
		})
		.returning();
	projectId = project.id;
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	await db.delete(tables.user).where(eq(tables.user.id, ownerId));
	await db.delete(tables.user).where(eq(tables.user.id, developerId));
	await rm(gitRoot, { recursive: true, force: true });
});

describe("project source routes", () => {
	test("lets members read the source and available moves", async () => {
		currentUser = developerId;
		const response = await app.request(`/projects/${projectId}/source`);
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toMatchObject({
			repository: { provider: "github", fullName: "acme/app" },
			codeStorageEnabled: true,
			canMoveToPloy: true,
			canMoveToGithub: false,
			activeMigration: null,
		});
	});

	test("refuses moves for non-managers", async () => {
		currentUser = developerId;
		const response = await move("move-to-ploy", { confirm: "MOVE" });
		expect(response.status).toBe(403);
	});

	test("requires typing MOVE", async () => {
		currentUser = ownerId;
		expect((await move("move-to-ploy", {})).status).toBe(400);
		expect((await move("move-to-ploy", { confirm: "yes" })).status).toBe(400);
	});

	test("queues a move to Ploy Git and refuses a concurrent one", async () => {
		currentUser = ownerId;
		const response = await move("move-to-ploy", {
			confirm: "MOVE",
			name: "moved-app",
		});
		expect(response.status).toBe(202);
		const { migration } = (await response.json()) as {
			migration: { kind: string; status: string; toRepositoryId: string };
		};
		expect(migration).toMatchObject({
			kind: SourceMigrationKind.GITHUB_TO_PLOY,
			status: SourceMigrationStatus.PENDING,
		});
		const target = await db.query.repository.findFirst({
			where: { id: { eq: migration.toRepositoryId } },
		});
		expect(target).toMatchObject({
			provider: RepositoryProvider.PLOY,
			storageRepoId: `${organizationId}/moved-app`,
			syncEnabled: false,
		});

		const concurrent = await move("move-to-ploy", { confirm: "MOVE" });
		expect(concurrent.status).toBe(409);
	});

	test("rejects GitHub sync when it is not enabled", async () => {
		currentUser = ownerId;
		const response = await move("enable-github-sync", { confirm: "MOVE" });
		expect(response.status).toBe(503);
	});
});
