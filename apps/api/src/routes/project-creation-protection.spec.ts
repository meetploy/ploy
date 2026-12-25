import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	db,
	DeploymentProtection,
	eq,
	OrganizationPlan,
	OrganizationRole,
	ProjectVisibility,
	tables,
} from "@meetploy/db";

import deployButton from "./deploy-button.js";
import { devAiRoutes } from "./dev-ai.js";
import { projects } from "./projects.js";
import { vercel } from "./vercel.js";

import type { ServerTypes } from "@/vars.js";

const github = vi.hoisted(() => ({
	repository: {
		id: 0,
		name: "app",
		full_name: "acme/app",
		private: true,
		html_url: "https://github.com/acme/app",
		clone_url: "https://github.com/acme/app.git",
		default_branch: "main",
		owner: { id: 1, login: "acme" },
	},
}));

vi.mock("@octokit/auth-app", () => ({
	createAppAuth: () => () => Promise.resolve({ token: "app-token" }),
}));
vi.mock("@octokit/rest", () => ({
	Octokit: class {
		public rest = {
			repos: {
				get: () => Promise.resolve({ data: github.repository }),
				listForAuthenticatedUser: () =>
					Promise.resolve({ data: [github.repository] }),
				listCommits: () => Promise.resolve({ data: [] }),
			},
		};

		public request(route: string) {
			if (route === "GET /repos/{owner}/{repo}/installation") {
				return Promise.resolve({
					data: { id: github.repository.id, account: { id: 1, login: "acme" } },
				});
			}
			return Promise.resolve({ data: { permissions: { push: true } } });
		}
	},
}));
vi.mock("@/lib/vercel.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getVercelProject: () =>
		Promise.resolve({
			id: "prj_1",
			name: "from-vercel",
			framework: "nextjs",
			link: {
				type: "github",
				org: "acme",
				repo: "app",
				productionBranch: "main",
			},
		}),
	listVercelProjectEnv: () => Promise.resolve([]),
}));
vi.mock("@/services/repo-scan.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	scanRepositoryForPloyProjects: () =>
		Promise.resolve({
			projects: [
				{
					configPath: "ploy.yaml",
					name: "app",
					config: { kind: "worker" },
				},
			],
			invalid: [],
		}),
}));

const key = randomUUID().slice(0, 8);
const userId = `cp-user-${key}`;
const organizationId = `cp-org-${key}`;
const randomId = () => Math.floor(Math.random() * 1_000_000_000);

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: userId } as ServerTypes["Variables"]["user"]);
	await next();
});
app.route("/projects", projects);
app.route("/projects", devAiRoutes);
app.route("/vercel", vercel);
app.route("/deploy-button", deployButton);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

async function post(url: string, body: object): Promise<Response> {
	return await app.request(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function createStoredRepository() {
	const [installation] = await db
		.insert(tables.githubInstallation)
		.values({
			githubInstallationId: github.repository.id,
			githubAccountId: "1",
			githubAccountLogin: "acme",
			userId,
		})
		.returning();
	const [repository] = await db
		.insert(tables.repository)
		.values({
			githubId: github.repository.id,
			name: "app",
			fullName: "acme/app",
			url: "https://github.com/acme/app",
			cloneUrl: "https://github.com/acme/app.git",
			userId,
			githubInstallationId: installation.id,
		})
		.returning();
	return repository;
}

/** Each way starts without projects, so the row it leaves is the one it made. */
async function onlyProject() {
	const rows = await db.query.project.findMany({
		where: { organizationId: { eq: organizationId } },
	});
	expect(rows).toHaveLength(1);
	return rows[0];
}

let gitRoot: string;

beforeAll(async () => {
	gitRoot = await mkdtemp(path.join(tmpdir(), "ploy-git-spec-"));
	vi.stubEnv("GITHUB_APP_ID", "1");
	vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "key");
	vi.stubEnv("CODE_STORAGE_ENABLED", "true");
	vi.stubEnv("PLOY_GIT_LOCAL_DIR", gitRoot);
	await db.insert(tables.user).values({
		id: userId,
		name: userId,
		email: `${userId}@example.com`,
		emailVerified: true,
	});
	await db.insert(tables.account).values({
		userId,
		providerId: "github",
		accountId: String(randomId()),
		accessToken: "user-token",
	});
	await db.insert(tables.organization).values({
		id: organizationId,
		name: "Creation",
		plan: OrganizationPlan.PRO,
	});
	await db
		.insert(tables.userOrganization)
		.values({ userId, organizationId, role: OrganizationRole.OWNER });
});

beforeEach(async () => {
	github.repository.id = randomId();
	await db
		.delete(tables.project)
		.where(eq(tables.project.organizationId, organizationId));
	await db
		.delete(tables.repository)
		.where(eq(tables.repository.userId, userId));
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
	await rm(gitRoot, { recursive: true, force: true });
});

describe("every way of creating a project starts it with private previews", () => {
	const newProject = { name: "app", organizationId };

	test("a connected GitHub repository (dashboard, onboarding, API, CLI)", async () => {
		const repository = await createStoredRepository();
		const response = await post("/projects", {
			...newProject,
			repositoryId: repository.id,
		});
		expect(response.status).toBe(201);
		const body = (await response.json()) as {
			project: { deploymentProtection: string };
		};
		expect(body.project.deploymentProtection).toBe("previews");
		expect((await onlyProject()).deploymentProtection).toBe("previews");
	});

	test("a GitHub import of a repository Ploy does not know yet", async () => {
		const response = await post("/projects", {
			...newProject,
			repositoryId: String(github.repository.id),
		});
		expect(response.status).toBe(201);
		expect((await onlyProject()).deploymentProtection).toBe("previews");
	});

	test("one ploy.yaml of a monorepo (project picker, detected projects)", async () => {
		const repository = await createStoredRepository();
		const response = await post("/projects", {
			...newProject,
			repositoryId: repository.id,
			ployConfigPath: "apps/web/ploy.yaml",
		});
		expect(response.status).toBe(201);
		const project = await onlyProject();
		expect(project.ployConfigPath).toBe("apps/web/ploy.yaml");
		expect(project.deploymentProtection).toBe("previews");
	});

	test("Ploy Git with a new and with an existing repository", async () => {
		const created = await post("/projects", {
			...newProject,
			source: "ploy",
			newRepository: { name: `app-${key}` },
		});
		expect(created.status).toBe(201);
		const { repository } = (await created.json()) as {
			repository: { id: string };
		};
		expect((await onlyProject()).deploymentProtection).toBe("previews");

		await db
			.delete(tables.project)
			.where(eq(tables.project.organizationId, organizationId));
		const reused = await post("/projects", {
			...newProject,
			source: "ploy",
			repositoryId: repository.id,
		});
		expect(reused.status).toBe(201);
		expect((await onlyProject()).deploymentProtection).toBe("previews");
	});

	test("a Vercel import", async () => {
		const response = await post("/vercel/migrate", {
			token: "token",
			organizationId,
			vercelProjectId: "prj_1",
		});
		expect(response.status).toBe(201);
		const project = await onlyProject();
		expect(project.name).toBe("from-vercel");
		expect(project.deploymentProtection).toBe("previews");
	});

	test("the Deploy button and templates", async () => {
		const repository = await createStoredRepository();
		const [attempt] = await db
			.insert(tables.deployButtonAttempt)
			.values({
				userId,
				organizationId,
				repositoryId: repository.id,
				expiresAt: new Date(Date.now() + 60_000),
				sourceOwner: "acme",
				sourceRepository: "template",
				sourceRef: "main",
				ployConfigPath: "ploy.yaml",
				targetOwner: "acme",
				targetAccountId: 1,
				targetRepository: "app",
				projectName: "from-template",
				visibility: ProjectVisibility.PRIVATE,
				environmentKeys: [],
				status: "ready",
			})
			.returning();
		const response = await post(
			`/deploy-button/attempts/${attempt.id}/deploy`,
			{ variables: [] },
		);
		expect(response.status).toBe(201);
		const project = await onlyProject();
		expect(project.name).toBe("from-template");
		expect(project.deploymentProtection).toBe("previews");
	});

	test("the hidden project behind the local AI binding", async () => {
		const response = await post("/projects/resolve-ai-binding", {
			repositoryFullName: "acme/unknown",
		});
		expect(response.status).toBe(200);
		expect((await onlyProject()).deploymentProtection).toBe("previews");
	});

	test("a new insert that says nothing about protection", async () => {
		await db.insert(tables.project).values({
			name: "app",
			organizationId,
			deploymentUrl: `cp-${key}`,
		});
		expect((await onlyProject()).deploymentProtection).toBe(
			DeploymentProtection.PREVIEWS,
		);
	});
});
