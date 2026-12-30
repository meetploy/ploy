import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
	db,
	DeploymentProtection,
	DeploymentStatus,
	eq,
	ProjectKind,
	tables,
} from "@meetploy/db";
import { newConfigVersion } from "@meetploy/shared";

import { resolveRoutes } from "./resolve.js";

// Integration test: exercises custom-domain resolution — serving domains and
// redirecting ones — against Postgres (no mocks).

const app = new OpenAPIHono();
app.route("/deployment-resolver", resolveRoutes);

const ORG_ID = "cd-int-org";
const PROJECT_ID = "cd-int-project";
const EMPTY_PROJECT_ID = "cd-int-empty-project";
const REPOSITORY_ID = "cd-int-repo";
const USER_ID = "cd-int-user";

const BASE_URL = "cd-int-primary";
const EMPTY_BASE_URL = "cd-int-empty";
const DEPLOYMENT_ID = "cd-int-deployment";

const SERVING_DOMAIN = "cd-int-example.com";
const REDIRECT_DOMAIN = "www.cd-int-example.com";
const EXTERNAL_REDIRECT_DOMAIN = "cd-int-old.com";
// A redirect on a project that has no deployments at all.
const ORPHAN_REDIRECT_DOMAIN = "cd-int-orphan.com";

interface ResolveBody {
	projectId?: string;
	deploymentId?: string;
	projectKind?: string;
	redirect?: { url: string; statusCode: number };
	environmentVariables?: Record<string, string>;
	accessProtection?: { signInUrl: string };
}

async function resolveHost(host: string): Promise<Response> {
	return await app.request(
		`/deployment-resolver/resolve?url=${encodeURIComponent(host)}`,
	);
}

describe("deployment-resolver /resolve — custom domains (integration)", () => {
	beforeAll(async () => {
		// Bypass the resolver's SWR/target caches so every call reads fresh.
		vi.stubEnv("E2E_TEST", "true");

		await db
			.insert(tables.organization)
			.values({ id: ORG_ID, name: "Custom Domain Integration Org" })
			.onConflictDoNothing();

		await db
			.insert(tables.user)
			.values({
				id: USER_ID,
				name: "Custom Domain Integration User",
				email: "cd-int-user@example.com",
				emailVerified: true,
			})
			.onConflictDoNothing();

		await db
			.insert(tables.repository)
			.values({
				id: REPOSITORY_ID,
				githubId: 999000001,
				name: "cd-int-repo",
				fullName: "cd-int/cd-int-repo",
				private: false,
				defaultBranch: "main",
				url: "https://github.com/cd-int/cd-int-repo",
				cloneUrl: "https://github.com/cd-int/cd-int-repo.git",
				sshUrl: "git@github.com:cd-int/cd-int-repo.git",
				userId: USER_ID,
			})
			.onConflictDoNothing();

		await db
			.insert(tables.project)
			.values([
				{
					id: PROJECT_ID,
					organizationId: ORG_ID,
					name: "Custom Domain Integration Project",
					kind: ProjectKind.DYNAMIC,
					deploymentUrl: BASE_URL,
					repositoryId: REPOSITORY_ID,
					latestDeploymentId: DEPLOYMENT_ID,
				},
				{
					id: EMPTY_PROJECT_ID,
					organizationId: ORG_ID,
					name: "Custom Domain Integration Empty Project",
					kind: ProjectKind.DYNAMIC,
					deploymentUrl: EMPTY_BASE_URL,
				},
			])
			.onConflictDoNothing();

		await db
			.insert(tables.deployment)
			.values({
				id: DEPLOYMENT_ID,
				projectId: PROJECT_ID,
				commitSha: "cd-int-sha",
				branch: "main",
				sanitizedBranch: "main",
				url: `cd-int--deploy.ploy.localtest.me`,
				status: DeploymentStatus.SUCCESS,
			})
			.onConflictDoNothing();

		await db
			.insert(tables.customDomain)
			.values([
				{
					projectId: PROJECT_ID,
					domain: SERVING_DOMAIN,
					branch: "main",
					redirectTo: null,
					verified: true,
				},
				{
					projectId: PROJECT_ID,
					domain: REDIRECT_DOMAIN,
					branch: null,
					redirectTo: `https://${SERVING_DOMAIN}`,
					verified: false,
				},
				{
					projectId: PROJECT_ID,
					domain: EXTERNAL_REDIRECT_DOMAIN,
					branch: null,
					redirectTo: "https://elsewhere.example/landing",
					verified: true,
				},
				{
					projectId: EMPTY_PROJECT_ID,
					domain: ORPHAN_REDIRECT_DOMAIN,
					branch: null,
					redirectTo: `https://${SERVING_DOMAIN}`,
					verified: true,
				},
			])
			.onConflictDoNothing();
	});

	afterAll(async () => {
		for (const projectId of [PROJECT_ID, EMPTY_PROJECT_ID]) {
			await db
				.delete(tables.customDomain)
				.where(eq(tables.customDomain.projectId, projectId));
			await db
				.delete(tables.deployment)
				.where(eq(tables.deployment.projectId, projectId));
			await db.delete(tables.project).where(eq(tables.project.id, projectId));
		}
		await db
			.delete(tables.repository)
			.where(eq(tables.repository.id, REPOSITORY_ID));
		await db.delete(tables.user).where(eq(tables.user.id, USER_ID));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, ORG_ID));
		vi.unstubAllEnvs();
	});

	it("serves the default-branch deployment for a serving custom domain", async () => {
		const res = await resolveHost(SERVING_DOMAIN);
		expect(res.status).toBe(200);

		const body = (await res.json()) as ResolveBody;
		expect(body.deploymentId).toBe(DEPLOYMENT_ID);
		expect(body.projectId).toBe(PROJECT_ID);
		expect(body.redirect).toBeUndefined();
	});

	it("keeps the domain of a new project public, its branch URL private", async () => {
		const access = async (host: string) =>
			((await (await resolveHost(host)).json()) as ResolveBody)
				.accessProtection;
		expect(await access(SERVING_DOMAIN)).toBeUndefined();
		expect(await access(`${BASE_URL}.ploy.localtest.me`)).toBeUndefined();
		expect(await access(`${BASE_URL}---main.ploy.localtest.me`)).toBeDefined();
	});

	it("never points PLOY_URL of the live site at a private URL", async () => {
		const setVerified = async (verified: boolean) => {
			await db
				.update(tables.customDomain)
				.set({ verified })
				.where(eq(tables.customDomain.domain, SERVING_DOMAIN));
		};
		await setVerified(false);
		const ployUrl = async (deploymentProtection: DeploymentProtection) => {
			await db
				.update(tables.project)
				.set({ deploymentProtection })
				.where(eq(tables.project.id, PROJECT_ID));
			const res = await resolveHost(`${BASE_URL}.ploy.localtest.me`);
			return ((await res.json()) as ResolveBody).environmentVariables?.PLOY_URL;
		};
		expect(await ployUrl(DeploymentProtection.NONE)).toBe(
			`http://${BASE_URL}---main.ploy.localtest.me`,
		);
		expect(await ployUrl(DeploymentProtection.PREVIEWS)).toBe(
			`http://${BASE_URL}.ploy.localtest.me`,
		);
		await setVerified(true);
	});

	it("preserves the custom domain for exact runtime delivery", async () => {
		const res = await app.request(
			`/deployment-resolver/runtime/${PROJECT_ID}/${DEPLOYMENT_ID}?host=${SERVING_DOMAIN}`,
		);
		expect(res.status).toBe(200);

		const body = (await res.json()) as ResolveBody;
		expect(body.deploymentId).toBe(DEPLOYMENT_ID);
		expect(body.environmentVariables?.PLOY_URL).toContain(SERVING_DOMAIN);
		expect(body.environmentVariables?.PLOY_LIVE_URL).toContain(SERVING_DOMAIN);
	});

	it("resolves the version of each value beside it, on both hosts", async () => {
		const write = newConfigVersion();
		await db.insert(tables.environmentVariable).values([
			{ projectId: PROJECT_ID, key: "VERSIONED", value: "one", ...write },
			{ projectId: PROJECT_ID, key: "LEGACY", value: "old" },
			// A project cannot vouch for its own values.
			{
				projectId: PROJECT_ID,
				key: "PLOY_CONFIG_VERSIONS",
				value: '{"LEGACY":"forged"}',
			},
		]);
		const loaded = async (host: string) => {
			const { environmentVariables = {} } = (await (
				await resolveHost(host)
			).json()) as ResolveBody;
			return {
				value: environmentVariables.VERSIONED,
				versions: JSON.parse(environmentVariables.PLOY_CONFIG_VERSIONS),
			};
		};
		const hosts = [SERVING_DOMAIN, `${BASE_URL}.ploy.localtest.me`];
		for (const host of hosts) {
			expect(await loaded(host)).toEqual({
				value: "one",
				versions: { VERSIONED: write.version },
			});
		}

		// A write by an API without versions: the new value has none.
		await db
			.update(tables.environmentVariable)
			.set({ value: "two", updatedAt: new Date(Date.now() + 1000) })
			.where(eq(tables.environmentVariable.key, "VERSIONED"));
		for (const host of hosts) {
			expect(await loaded(host)).toEqual({ value: "two", versions: {} });
		}
	});

	it("returns a 308 redirect instruction for a redirecting custom domain", async () => {
		const res = await resolveHost(REDIRECT_DOMAIN);
		expect(res.status).toBe(200);

		const body = (await res.json()) as ResolveBody;
		expect(body.redirect).toEqual({
			url: `https://${SERVING_DOMAIN}`,
			statusCode: 308,
		});
		// A redirect resolves no deployment and needs no bindings.
		expect(body.deploymentId).toBeUndefined();
		expect(body.projectKind).toBeUndefined();
		// The owning project is still reported so logging keeps working.
		expect(body.projectId).toBe(PROJECT_ID);
	});

	it("supports redirecting to an external URL with a path", async () => {
		const res = await resolveHost(EXTERNAL_REDIRECT_DOMAIN);
		expect(res.status).toBe(200);

		const body = (await res.json()) as ResolveBody;
		expect(body.redirect).toEqual({
			url: "https://elsewhere.example/landing",
			statusCode: 308,
		});
	});

	it("resolves a redirect on a project that has no deployments", async () => {
		const res = await resolveHost(ORPHAN_REDIRECT_DOMAIN);
		expect(res.status).toBe(200);

		const body = (await res.json()) as ResolveBody;
		expect(body.redirect?.statusCode).toBe(308);
		expect(body.deploymentId).toBeUndefined();
	});

	it("marks an unverified redirect domain verified once traffic arrives", async () => {
		await resolveHost(REDIRECT_DOMAIN);

		const row = await db.query.customDomain.findFirst({
			where: { domain: { eq: REDIRECT_DOMAIN } },
		});

		expect(row?.verified).toBe(true);
		expect(row?.verifiedAt).not.toBeNull();
	});
});
