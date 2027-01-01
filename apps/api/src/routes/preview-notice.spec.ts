import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import {
	db,
	DeploymentProtection,
	DeploymentStatus,
	EnvironmentVariableKind,
	eq,
	OrganizationRole,
	ProjectKind,
	RepositoryProvider,
	tables,
} from "@meetploy/db";

import { previewNotice } from "./preview-notice.js";
import { projects } from "./projects.js";

import type { ServerTypes } from "@/vars.js";

const key = randomUUID().slice(0, 8);
const organizationId = `pn-org-${key}`;
const projectId = `pn-project-${key}`;
const repositoryId = `pn-repo-${key}`;
const users = {
	owner: `pn-owner-${key}`,
	admin: `pn-admin-${key}`,
	member: `pn-member-${key}`,
	viewer: `pn-viewer-${key}`,
	outsider: `pn-outsider-${key}`,
};
type Role = keyof typeof users;

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", {
		id: users[c.req.header("x-role") as Role],
	} as ServerTypes["Variables"]["user"]);
	await next();
});
app.route("/projects", projects);
app.route("/projects", previewNotice);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

async function call(role: Role, path: string, method = "GET", body?: object) {
	return await app.request(`/projects/${projectId}/${path}`, {
		method,
		headers: { "x-role": role, "content-type": "application/json" },
		...(body ? { body: JSON.stringify(body) } : {}),
	});
}

async function notice(role: Role = "owner") {
	const response = await call(role, "preview-notice");
	expect(response.status).toBe(200);
	return ((await response.json()) as { notice: unknown }).notice;
}

async function deploy(
	branch: string,
	status = DeploymentStatus.SUCCESS,
	kind: ProjectKind | null = null,
) {
	await db.insert(tables.deployment).values({
		projectId,
		kind,
		branch,
		sanitizedBranch: branch,
		commitSha: randomUUID(),
		url: randomUUID(),
		status,
	});
}

async function protection() {
	return (
		await db.query.project.findFirst({ where: { id: { eq: projectId } } })
	)?.deploymentProtection;
}

async function setProtection(deploymentProtection: DeploymentProtection) {
	await db
		.update(tables.project)
		.set({ deploymentProtection })
		.where(eq(tables.project.id, projectId));
}

async function createDatabase(name: string) {
	const [database] = await db
		.insert(tables.database)
		.values({ organizationId, name })
		.returning();
	return database.id;
}

beforeAll(async () => {
	await db.insert(tables.user).values(
		Object.values(users).map((id) => ({
			id,
			email: `${id}@example.com`,
		})),
	);
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Notice" });
	await db.insert(tables.userOrganization).values([
		{ userId: users.owner, organizationId, role: OrganizationRole.OWNER },
		{ userId: users.admin, organizationId, role: OrganizationRole.ADMIN },
		{ userId: users.member, organizationId, role: OrganizationRole.DEVELOPER },
		{ userId: users.viewer, organizationId, role: OrganizationRole.VIEWER },
	]);
	await db.insert(tables.repository).values({
		id: repositoryId,
		provider: RepositoryProvider.PLOY,
		name: "app",
		fullName: `${organizationId}/app`,
		url: "https://git.invalid/app",
		cloneUrl: "https://git.invalid/app.git",
		defaultBranch: "main",
		userId: users.owner,
		organizationId,
		storageRepoId: `${organizationId}/app`,
	});
});

beforeEach(async () => {
	await db.delete(tables.project).where(eq(tables.project.id, projectId));
	await db
		.delete(tables.database)
		.where(eq(tables.database.organizationId, organizationId));
	await db.insert(tables.project).values({
		id: projectId,
		name: "app",
		organizationId,
		repositoryId,
		kind: ProjectKind.DYNAMIC,
		deploymentUrl: projectId,
		deploymentProtection: DeploymentProtection.NONE,
	});
});

afterAll(async () => {
	await db.delete(tables.project).where(eq(tables.project.id, projectId));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	for (const id of Object.values(users)) {
		await db.delete(tables.user).where(eq(tables.user.id, id));
	}
});

describe("who sees the notice", () => {
	beforeEach(async () => {
		await deploy("feature");
	});

	test("owners and admins, because only they can change the setting", async () => {
		expect(await notice("owner")).not.toBeNull();
		expect(await notice("admin")).not.toBeNull();
		expect(await notice("member")).toBeNull();
		expect(await notice("viewer")).toBeNull();
		expect((await call("outsider", "preview-notice")).status).toBe(404);
	});

	test("nobody once previews are private", async () => {
		await setProtection(DeploymentProtection.PREVIEWS);
		expect(await notice()).toBeNull();
		await setProtection(DeploymentProtection.ALL);
		expect(await notice()).toBeNull();
	});

	test("not the person who dismissed it, for this project, for good", async () => {
		expect(
			(await call("member", "preview-notice/dismiss", "POST")).status,
		).toBe(403);
		for (let i = 0; i < 2; i++) {
			expect(
				(await call("owner", "preview-notice/dismiss", "POST")).status,
			).toBe(200);
		}
		await deploy("another");
		expect(await notice("owner")).toBeNull();
		expect(await notice("admin")).not.toBeNull();
	});

	test("not the person who chose public previews in the settings", async () => {
		await setProtection(DeploymentProtection.PREVIEWS);
		const response = await call("owner", "deployment-protection", "PATCH", {
			deploymentProtection: "none",
		});
		expect(response.status).toBe(200);
		expect(await notice("owner")).toBeNull();
		expect(await notice("admin")).not.toBeNull();
	});
});

describe("what the notice names", () => {
	test("nothing while no version is deployed", async () => {
		await deploy("main", DeploymentStatus.FAILURE);
		expect(await notice()).toBeNull();
	});

	test("only what the project has", async () => {
		await deploy("feature");
		expect(await notice()).toEqual({
			hasPreviews: true,
			reaches: [],
			hasCustomDomain: false,
		});

		await db.insert(tables.projectDatabaseBinding).values({
			projectId,
			databaseId: await createDatabase("one"),
			bindingName: "DB",
		});
		await db.insert(tables.environmentVariable).values({
			projectId,
			key: "PLAIN",
			value: "value",
		});
		expect(await notice()).toMatchObject({
			reaches: ["database", "environment"],
		});

		await db.insert(tables.projectDatabaseBinding).values({
			projectId,
			databaseId: await createDatabase("two"),
			bindingName: "DB2",
		});
		await db.insert(tables.environmentVariable).values({
			projectId,
			key: "SECRET",
			value: "value",
			kind: EnvironmentVariableKind.SECRET,
		});
		const [files] = await db
			.insert(tables.fileStorage)
			.values({ organizationId, name: `files-${key}` })
			.returning();
		await db.insert(tables.projectFileStorageBinding).values({
			projectId,
			fileStorageId: files.id,
			bindingName: "FILES",
		});
		expect(await notice()).toMatchObject({
			reaches: ["databases", "files", "secrets"],
		});

		await db
			.update(tables.project)
			.set({ kind: ProjectKind.STATIC })
			.where(eq(tables.project.id, projectId));
		expect(await notice()).toMatchObject({ reaches: [] });
	});

	test("reports a worker preview on a static project even alongside static and legacy previews", async () => {
		await db
			.update(tables.project)
			.set({ kind: ProjectKind.STATIC })
			.where(eq(tables.project.id, projectId));
		await db
			.insert(tables.projectDatabaseBinding)
			.values({
				projectId,
				databaseId: await createDatabase("worker"),
				bindingName: "DB",
			});
		await db
			.insert(tables.environmentVariable)
			.values({
				projectId,
				key: "SECRET",
				value: "value",
				kind: EnvironmentVariableKind.SECRET,
			});
		await deploy("feature", DeploymentStatus.SUCCESS, ProjectKind.STATIC);
		await deploy("legacy");
		await deploy("failed", DeploymentStatus.FAILURE, ProjectKind.DYNAMIC);
		expect(await notice()).toMatchObject({ hasPreviews: true, reaches: [] });
		await deploy("worker", DeploymentStatus.SUCCESS, ProjectKind.DYNAMIC);
		expect(await notice()).toMatchObject({
			hasPreviews: true,
			reaches: ["database", "secrets"],
		});
	});

	test("uses only preview kinds when previews exist and falls back for legacy rows", async () => {
		await db
			.insert(tables.environmentVariable)
			.values({ projectId, key: "VALUE", value: "example" });
		await deploy("main", DeploymentStatus.SUCCESS, ProjectKind.STATIC);
		expect(await notice()).toMatchObject({ hasPreviews: false, reaches: [] });
		await deploy("main", DeploymentStatus.SUCCESS, ProjectKind.DYNAMIC);
		expect(await notice()).toMatchObject({
			hasPreviews: false,
			reaches: ["environment"],
		});
		await deploy("feature", DeploymentStatus.SUCCESS, ProjectKind.STATIC);
		expect(await notice()).toMatchObject({ hasPreviews: true, reaches: [] });
		await deploy("legacy");
		expect(await notice()).toMatchObject({
			hasPreviews: true,
			reaches: ["environment"],
		});
	});

	test("sign-in data only where the deployments get it", async () => {
		const databaseId = await createDatabase("auth");
		await db
			.insert(tables.projectDatabaseBinding)
			.values({ projectId, databaseId, bindingName: "DB" });
		await db.insert(tables.projectAuthBinding).values({
			projectId,
			databaseId,
			bindingName: "AUTH",
			jwtSecret: "secret",
			schemaReady: true,
			previewsEnabled: false,
		});

		await deploy("main");
		expect(await notice()).toMatchObject({
			hasPreviews: false,
			reaches: ["database", "auth"],
		});
		await deploy("feature");
		expect(await notice()).toMatchObject({ hasPreviews: true, reaches: [] });

		await db
			.update(tables.projectAuthBinding)
			.set({ previewsEnabled: true })
			.where(eq(tables.projectAuthBinding.projectId, projectId));
		expect(await notice()).toMatchObject({ reaches: ["database", "auth"] });
	});

	test("a domain of the live site, not one that waits or redirects", async () => {
		await deploy("main");
		await db.insert(tables.customDomain).values([
			{ projectId, domain: `wait-${key}.example`, branch: "main" },
			{
				projectId,
				domain: `www-${key}.example`,
				redirectTo: "https://example.com",
				verified: true,
			},
		]);
		expect(await notice()).toMatchObject({ hasCustomDomain: false });
		await db.insert(tables.customDomain).values({
			projectId,
			domain: `live-${key}.example`,
			branch: "main",
			verified: true,
		});
		expect(await notice()).toMatchObject({ hasCustomDomain: true });
	});
});

describe("make previews private", () => {
	const makePrivate = async (role: Role) =>
		await call(role, "preview-notice/make-private", "POST");

	test("only owners and admins", async () => {
		for (const [role, status] of [
			["outsider", 404],
			["viewer", 403],
			["member", 403],
		] as const) {
			expect((await makePrivate(role)).status).toBe(status);
		}
		expect(await protection()).toBe("none");

		const response = await makePrivate("admin");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ deploymentProtection: "previews" });
		expect(await protection()).toBe("previews");
	});

	test("never weakens a project that is fully private by now", async () => {
		await setProtection(DeploymentProtection.ALL);
		const response = await makePrivate("owner");
		expect(await response.json()).toEqual({ deploymentProtection: "all" });
		expect(await protection()).toBe("all");
	});
});
