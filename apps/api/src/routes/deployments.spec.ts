import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	db,
	DeploymentStatus,
	eq,
	OrganizationRole,
	tables,
	ProjectKind,
} from "@meetploy/db";

import { deployments } from "./deployments.js";

import type { ServerTypes } from "@/vars.js";

const testApp = new OpenAPIHono<ServerTypes>();

testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");

	if (!userId) {
		throw new Error("Missing test user id");
	}

	c.set("user", {
		id: userId,
		name: "Deployment authorization test user",
		email: `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);

	await next();
});
testApp.route("/deployments", deployments);

describe("deployment organization authorization", () => {
	const fixtureKey = crypto.randomUUID();
	const createdUserIds: string[] = [];
	const createdOrganizationIds: string[] = [];
	let memberId: string;
	let viewerId: string;
	let repositoryOwnerId: string;
	let repositoryProjectId: string;
	let repositoryDeploymentId: string;
	let repositorylessRetryDeploymentId: string;
	let repositorylessCancelDeploymentId: string;

	beforeAll(async () => {
		const [member, repositoryOwner, viewer] = await db
			.insert(tables.user)
			.values([
				{
					email: `deployment-member-${fixtureKey}@example.com`,
					emailVerified: true,
				},
				{
					email: `deployment-repository-owner-${fixtureKey}@example.com`,
					emailVerified: true,
				},
				{
					email: `deployment-viewer-${fixtureKey}@example.com`,
					emailVerified: true,
				},
			])
			.returning();

		memberId = member.id;
		repositoryOwnerId = repositoryOwner.id;
		viewerId = viewer.id;
		createdUserIds.push(memberId, repositoryOwnerId, viewerId);

		const [organization] = await db
			.insert(tables.organization)
			.values({ name: `Deployment authorization ${fixtureKey}` })
			.returning();
		createdOrganizationIds.push(organization.id);

		await db.insert(tables.userOrganization).values([
			{
				userId: memberId,
				organizationId: organization.id,
				role: OrganizationRole.DEVELOPER,
			},
			{
				userId: viewerId,
				organizationId: organization.id,
				role: OrganizationRole.VIEWER,
			},
		]);

		const [repository] = await db
			.insert(tables.repository)
			.values({
				githubId: Math.floor(Math.random() * 1_000_000_000),
				name: `authorization-${fixtureKey}`,
				fullName: `test/authorization-${fixtureKey}`,
				url: `https://github.com/test/authorization-${fixtureKey}`,
				cloneUrl: `https://github.com/test/authorization-${fixtureKey}.git`,
				sshUrl: `git@github.com:test/authorization-${fixtureKey}.git`,
				userId: repositoryOwnerId,
			})
			.returning();

		const [repositoryProject, repositorylessProject] = await db
			.insert(tables.project)
			.values([
				{
					name: `Repository project ${fixtureKey}`,
					organizationId: organization.id,
					repositoryId: repository.id,
					deploymentUrl: `repository-${fixtureKey}`,
				},
				{
					name: `Repository-less project ${fixtureKey}`,
					organizationId: organization.id,
					deploymentUrl: `repositoryless-${fixtureKey}`,
					ai: true,
				},
			])
			.returning();

		const [repositoryDeployment, repositorylessRetry, repositorylessCancel] =
			await db
				.insert(tables.deployment)
				.values([
					{
						projectId: repositoryProject.id,
						commitSha: "repository-commit",
						status: DeploymentStatus.SUCCESS,
						url: `repository-${fixtureKey}--commit`,
					},
					{
						projectId: repositorylessProject.id,
						commitSha: "repositoryless-retry-commit",
						status: DeploymentStatus.FAILURE,
						url: `repositoryless-${fixtureKey}--retry`,
					},
					{
						projectId: repositorylessProject.id,
						commitSha: "repositoryless-cancel-commit",
						status: DeploymentStatus.PENDING,
						url: `repositoryless-${fixtureKey}--cancel`,
					},
				])
				.returning();

		repositoryProjectId = repositoryProject.id;
		repositoryDeploymentId = repositoryDeployment.id;
		repositorylessRetryDeploymentId = repositorylessRetry.id;
		repositorylessCancelDeploymentId = repositorylessCancel.id;
	});

	afterAll(async () => {
		for (const userId of createdUserIds) {
			await db.delete(tables.user).where(eq(tables.user.id, userId));
		}
		for (const organizationId of createdOrganizationIds) {
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, organizationId));
		}
	});

	test("lists deployments by project organization membership", async () => {
		const memberResponse = await testApp.request("/deployments", {
			headers: { "x-test-user-id": memberId },
		});
		expect(memberResponse.status).toBe(200);
		const memberBody = (await memberResponse.json()) as {
			deployments: Array<{ id: string }>;
		};
		expect(memberBody.deployments.map(({ id }) => id)).toEqual(
			expect.arrayContaining([
				repositoryDeploymentId,
				repositorylessRetryDeploymentId,
				repositorylessCancelDeploymentId,
			]),
		);

		const repositoryOwnerResponse = await testApp.request("/deployments", {
			headers: { "x-test-user-id": repositoryOwnerId },
		});
		expect(repositoryOwnerResponse.status).toBe(200);
		const repositoryOwnerBody = (await repositoryOwnerResponse.json()) as {
			deployments: Array<{ id: string }>;
		};
		expect(repositoryOwnerBody.deployments).toEqual([]);
	});

	test.each(["", "/logs", "/live-logs", "/request-logs"])(
		"denies repository-less deployment reads at %s without membership",
		async (path) => {
			const response = await testApp.request(
				`/deployments/${repositorylessRetryDeploymentId}${path}`,
				{ headers: { "x-test-user-id": repositoryOwnerId } },
			);

			expect(response.status).toBe(403);
		},
	);

	test("ignores repository ownership when authorizing deployment details", async () => {
		const ownerResponse = await testApp.request(
			`/deployments/${repositoryDeploymentId}`,
			{ headers: { "x-test-user-id": repositoryOwnerId } },
		);
		expect(ownerResponse.status).toBe(403);

		const memberResponse = await testApp.request(
			`/deployments/${repositoryDeploymentId}`,
			{ headers: { "x-test-user-id": memberId } },
		);
		expect(memberResponse.status).toBe(200);
	});

	test("rollback restores the recorded kind and keeps it for legacy deployments", async () => {
		const projectId = repositoryProjectId;
		const [worker] = await db
			.insert(tables.deployment)
			.values({
				projectId,
				commitSha: "worker-commit",
				status: DeploymentStatus.SUCCESS,
				kind: ProjectKind.DYNAMIC,
				url: `repository-${fixtureKey}--worker`,
			})
			.returning();
		for (const id of [worker.id, repositoryDeploymentId]) {
			const response = await testApp.request(`/deployments/${id}/rollback`, {
				method: "POST",
				headers: { "x-test-user-id": memberId },
			});
			expect(response.status).toBe(200);
			expect(
				await db.query.project.findFirst({ where: { id: projectId } }),
			).toMatchObject({
				latestDeploymentId: id,
				kind: ProjectKind.DYNAMIC,
			});
		}
	});

	test.each([
		["retry", () => repositorylessRetryDeploymentId],
		["cancel", () => repositorylessCancelDeploymentId],
		["rollback", () => repositoryDeploymentId],
	] as const)(
		"denies deployment %s without project organization membership",
		async (operation, getDeploymentId) => {
			const response = await testApp.request(
				`/deployments/${getDeploymentId()}/${operation}`,
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-test-user-id": repositoryOwnerId,
					},
					body: operation === "retry" ? "{}" : undefined,
				},
			);

			expect(response.status).toBe(403);
		},
	);

	test.each([
		["retry", () => repositorylessRetryDeploymentId],
		["cancel", () => repositorylessCancelDeploymentId],
		["rollback", () => repositoryDeploymentId],
	] as const)("denies deployment %s to viewers", async (operation, getId) => {
		const response = await testApp.request(
			`/deployments/${getId()}/${operation}`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-test-user-id": viewerId,
				},
				body: operation === "retry" ? "{}" : undefined,
			},
		);

		expect(response.status).toBe(403);
	});
});
