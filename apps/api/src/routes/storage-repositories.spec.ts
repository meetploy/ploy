import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	db,
	eq,
	OrganizationRole,
	ProjectStatus,
	RepositoryProvider,
	SandboxStatus,
	tables,
} from "@meetploy/db";

import { storageRepositories } from "./storage-repositories.js";

import type { ServerTypes } from "@/vars.js";

const key = randomUUID();
const userId = `sr-user-${key}`;
const organizationId = `sr-org-${key}`;

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	const user = await db.query.user.findFirst({ where: { id: userId } });
	c.set("user", user ? { ...user, name: user.name ?? "" } : null);
	await next();
});
app.route("/", storageRepositories);

describe("Ploy Git repository deletion", () => {
	let root: string;
	let repositoryId: string;
	let files: string;

	beforeAll(async () => {
		await db.insert(tables.user).values({
			id: userId,
			email: `${userId}@example.com`,
		});
		await db
			.insert(tables.organization)
			.values({ id: organizationId, name: "Repository deletion" });
		await db.insert(tables.userOrganization).values({
			userId,
			organizationId,
			role: OrganizationRole.OWNER,
		});
	});

	beforeEach(async () => {
		root = await mkdtemp(path.join(tmpdir(), "ploy-git-spec-"));
		vi.stubEnv("PLOY_GIT_LOCAL_DIR", root);
		const storageRepoId = `${organizationId}/${randomUUID()}`;
		files = path.join(root, `${storageRepoId}.git`);
		await mkdir(files, { recursive: true });
		const [repository] = await db
			.insert(tables.repository)
			.values({
				provider: RepositoryProvider.PLOY,
				name: "app",
				fullName: storageRepoId,
				url: `https://git.invalid/${storageRepoId}`,
				cloneUrl: `https://git.invalid/${storageRepoId}.git`,
				userId,
				organizationId,
				storageRepoId,
			})
			.returning();
		repositoryId = repository.id;
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await db
			.delete(tables.sandboxRecipeOperation)
			.where(eq(tables.sandboxRecipeOperation.organizationId, organizationId));
		await rm(root, { recursive: true, force: true });
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		await db.delete(tables.user).where(eq(tables.user.id, userId));
	});

	const deleteRepository = async () =>
		await app.request(`/${organizationId}/repositories/${repositoryId}`, {
			method: "DELETE",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ confirm: "DELETE" }),
		});
	const row = async () =>
		await db.query.repository.findFirst({ where: { id: repositoryId } });

	async function createProject(status: ProjectStatus) {
		const id = randomUUID();
		await db.insert(tables.project).values({
			id,
			name: "Repository deletion",
			organizationId,
			repositoryId,
			deploymentUrl: id,
			status,
		});
		await db.insert(tables.sandbox).values({
			organizationId,
			projectId: id,
			externalId: "fixture",
			volumeName: "fixture",
			image: "fixture",
			status: SandboxStatus.SLEEPING,
		});
		return id;
	}

	test("deletes the files and the row", async () => {
		expect((await deleteRepository()).status).toBe(200);
		expect(existsSync(files)).toBe(false);
		expect(await row()).toBeUndefined();
	});

	test("deletes a repository whose files are already gone", async () => {
		await rm(files, { recursive: true });
		expect((await deleteRepository()).status).toBe(200);
		expect(await row()).toBeUndefined();
	});

	test.each([
		[ProjectStatus.ACTIVE, false, "Delete or move the projects"],
		[ProjectStatus.DELETED, false, "still being cleaned up"],
		[ProjectStatus.DELETED, true, "still being cleaned up"],
	])(
		"touches nothing while a project is %s (recipe operation: %s)",
		async (status, withOperation, message) => {
			const projectId = await createProject(status);
			if (withOperation) {
				await db.insert(tables.sandboxRecipeOperation).values({
					organizationId,
					projectId,
					idempotencyKey: projectId,
					recipeHash: "fixture",
					sourceDigest: "fixture",
					recipe: {},
					state: {},
					expiresAt: new Date(),
				});
			}

			const response = await deleteRepository();

			expect(response.status).toBe(409);
			expect(await response.text()).toContain(message);
			expect(existsSync(files)).toBe(true);
			expect(await row()).toBeDefined();
			expect(
				await db.query.sandbox.findFirst({ where: { projectId } }),
			).toBeDefined();
		},
	);

	test("names the live project when a deleted one is there as well", async () => {
		await createProject(ProjectStatus.DELETED);
		await createProject(ProjectStatus.ACTIVE);
		expect(await (await deleteRepository()).text()).toContain(
			"Delete or move the projects",
		);
	});

	test("keeps the row when the files can not be deleted, so it can be repeated", async () => {
		const file = path.join(root, "not-a-directory");
		await writeFile(file, "");
		vi.stubEnv("PLOY_GIT_LOCAL_DIR", file);
		expect((await deleteRepository()).status).toBe(500);
		expect(await row()).toBeDefined();

		vi.stubEnv("PLOY_GIT_LOCAL_DIR", root);
		expect((await deleteRepository()).status).toBe(200);
		expect(existsSync(files)).toBe(false);
		expect(await row()).toBeUndefined();
	});
});
