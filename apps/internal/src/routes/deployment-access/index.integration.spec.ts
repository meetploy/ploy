import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { resolveRoutes } from "@/routes/deployment-resolver/resolve.js";

import {
	db,
	DeploymentProtection,
	DeploymentStatus,
	eq,
	isProjectHostname,
	issueDeploymentAccessCode,
	OrganizationRole,
	ProjectKind,
	tables,
} from "@meetploy/db";

import { deploymentAccessRoutes } from "./index.js";

const app = new OpenAPIHono();
app.route("/deployment-resolver", resolveRoutes);
app.route("/deployment-access", deploymentAccessRoutes);

const ORG_ID = "access-int-org";
const OTHER_ORG_ID = "access-int-other-org";
const PROJECT_ID = "access-int-project";
const MEMBER_ID = "access-int-member";
const OUTSIDER_ID = "access-int-outsider";
const BASE_URL = "access-int-app";
const HOST = `${BASE_URL}.ploy.localtest.me`;
const BRANCH_HOST = `${BASE_URL}---feature.ploy.localtest.me`;
const SHA_URL = `${BASE_URL}--c0ffee1`;

async function post(path: string, body: unknown): Promise<Response> {
	return await app.request(`/deployment-access/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function protectionOf(host: string): Promise<unknown> {
	const res = await app.request(
		`/deployment-resolver/resolve?url=${encodeURIComponent(host)}`,
	);
	expect(res.status).toBe(200);
	return ((await res.json()) as { accessProtection?: unknown })
		.accessProtection;
}

async function setProtection(protection: DeploymentProtection) {
	await db
		.update(tables.project)
		.set({ deploymentProtection: protection })
		.where(eq(tables.project.id, PROJECT_ID));
}

describe("deployment access (integration)", () => {
	beforeAll(async () => {
		vi.stubEnv("E2E_TEST", "true");
		vi.stubEnv("UI_URL", "http://localhost:3002");

		await db
			.insert(tables.organization)
			.values([
				{ id: ORG_ID, name: "Access Org" },
				{ id: OTHER_ORG_ID, name: "Other Org" },
			])
			.onConflictDoNothing();
		await db
			.insert(tables.user)
			.values([
				{ id: MEMBER_ID, email: "access-member@example.com" },
				{ id: OUTSIDER_ID, email: "access-outsider@example.com" },
			])
			.onConflictDoNothing();
		await db
			.insert(tables.userOrganization)
			.values([
				{
					userId: MEMBER_ID,
					organizationId: ORG_ID,
					role: OrganizationRole.VIEWER,
				},
				{
					userId: OUTSIDER_ID,
					organizationId: OTHER_ORG_ID,
					role: OrganizationRole.OWNER,
				},
			])
			.onConflictDoNothing();
		await db
			.insert(tables.project)
			.values({
				id: PROJECT_ID,
				organizationId: ORG_ID,
				name: "Access Project",
				kind: ProjectKind.DYNAMIC,
				deploymentUrl: BASE_URL,
				latestDeploymentId: "access-int-main",
			})
			.onConflictDoNothing();
		await db
			.insert(tables.deployment)
			.values([
				{
					id: "access-int-main",
					projectId: PROJECT_ID,
					commitSha: "main-sha",
					branch: "main",
					sanitizedBranch: "main",
					url: SHA_URL,
					status: DeploymentStatus.SUCCESS,
				},
				{
					id: "access-int-feature",
					projectId: PROJECT_ID,
					commitSha: "feature-sha",
					branch: "feature",
					sanitizedBranch: "feature",
					url: `${BASE_URL}--feature1`,
					status: DeploymentStatus.SUCCESS,
				},
			])
			.onConflictDoNothing();
	});

	afterAll(async () => {
		await db
			.delete(tables.deployment)
			.where(eq(tables.deployment.projectId, PROJECT_ID));
		await db.delete(tables.project).where(eq(tables.project.id, PROJECT_ID));
		for (const id of [MEMBER_ID, OUTSIDER_ID]) {
			await db.delete(tables.user).where(eq(tables.user.id, id));
		}
		for (const id of [ORG_ID, OTHER_ORG_ID]) {
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, id));
		}
		vi.unstubAllEnvs();
	});

	it("protects the surfaces the project setting names", async () => {
		const signIn = { signInUrl: "http://localhost:3002/deployment-access" };

		await setProtection(DeploymentProtection.NONE);
		expect(await protectionOf(HOST)).toBeUndefined();
		expect(await protectionOf(BRANCH_HOST)).toBeUndefined();

		await setProtection(DeploymentProtection.PREVIEWS);
		expect(await protectionOf(HOST)).toBeUndefined();
		expect(await protectionOf(BRANCH_HOST)).toEqual(signIn);
		expect(await protectionOf(`${SHA_URL}.ploy.localtest.me`)).toEqual(signIn);

		await setProtection(DeploymentProtection.ALL);
		expect(await protectionOf(HOST)).toEqual(signIn);
		expect(await protectionOf(BRANCH_HOST)).toEqual(signIn);
	});

	it("knows which hosts serve the project", async () => {
		const project = { id: PROJECT_ID, deploymentUrl: BASE_URL };
		const platform = "ploy.localtest.me";
		expect(await isProjectHostname(project, HOST, platform)).toBe(true);
		expect(await isProjectHostname(project, BRANCH_HOST, platform)).toBe(true);
		expect(
			await isProjectHostname(project, `${SHA_URL}.${platform}`, platform),
		).toBe(true);
		expect(
			await isProjectHostname(project, `${BASE_URL}x.${platform}`, platform),
		).toBe(false);
		expect(
			await isProjectHostname(
				project,
				`${BASE_URL}--other.${platform}`,
				platform,
			),
		).toBe(false);
		expect(await isProjectHostname(project, "evil.example", platform)).toBe(
			false,
		);
	});

	it("trades a code once, on its own host, for a session", async () => {
		const scope = { projectId: PROJECT_ID, host: HOST };
		const code = await issueDeploymentAccessCode(MEMBER_ID, scope);

		const wrongHost = await post("exchange", {
			code,
			projectId: PROJECT_ID,
			host: BRANCH_HOST,
		});
		expect(wrongHost.status).toBe(403);
		// A failed attempt still burns the code.
		expect((await post("exchange", { code, ...scope })).status).toBe(403);

		const fresh = await issueDeploymentAccessCode(MEMBER_ID, scope);
		const exchanged = await post("exchange", { code: fresh, ...scope });
		expect(exchanged.status).toBe(200);
		const { token, user } = (await exchanged.json()) as {
			token: string;
			user: { id: string; email: string };
		};
		expect(user).toEqual({ id: MEMBER_ID, email: "access-member@example.com" });
		expect((await post("exchange", { code: fresh, ...scope })).status).toBe(
			403,
		);

		expect((await post("verify", { token, ...scope })).status).toBe(200);
		expect(
			(
				await post("verify", {
					token,
					projectId: PROJECT_ID,
					host: BRANCH_HOST,
				})
			).status,
		).toBe(403);

		// Leaving the organization ends access on the next check.
		await db
			.delete(tables.userOrganization)
			.where(eq(tables.userOrganization.userId, MEMBER_ID));
		expect((await post("verify", { token, ...scope })).status).toBe(403);
		await db.insert(tables.userOrganization).values({
			userId: MEMBER_ID,
			organizationId: ORG_ID,
			role: OrganizationRole.VIEWER,
		});
		expect((await post("verify", { token, ...scope })).status).toBe(200);

		expect((await post("revoke", { token })).status).toBe(204);
		expect((await post("verify", { token, ...scope })).status).toBe(403);
	});

	it("never grants a session to someone outside the organization", async () => {
		const scope = { projectId: PROJECT_ID, host: HOST };
		const code = await issueDeploymentAccessCode(OUTSIDER_ID, scope);
		expect((await post("exchange", { code, ...scope })).status).toBe(403);
	});
});
