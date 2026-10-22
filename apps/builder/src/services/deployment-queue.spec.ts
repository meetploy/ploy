import { randomInt, randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { db, DeploymentStatus, eq, tables } from "@meetploy/db";

import { processDeploymentJob } from "./deployment-processor.js";
import {
	findPendingDeployments,
	isNextDeployment,
} from "./deployment-queue.js";
import { getProjectBuildLockKey, runningDeployments } from "./lock-manager.js";

describe("deployment queue", () => {
	let organizationId: string;
	let projectId: string;
	let otherProjectId: string;
	const createdAt = new Date("2000-01-01T00:00:00Z");

	beforeEach(async () => {
		organizationId = randomUUID();
		projectId = randomUUID();
		otherProjectId = randomUUID();
		await db.insert(tables.organization).values({
			id: organizationId,
			name: "Deployment queue test",
		});
		await db.insert(tables.project).values(
			[projectId, otherProjectId].map((id) => ({
				id,
				organizationId,
				name: "Deployment queue test",
				deploymentUrl: id,
			})),
		);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	});

	async function enqueue(
		offset: number,
		overrides: Partial<typeof tables.deployment.$inferInsert> = {},
	) {
		const [deployment] = await db
			.insert(tables.deployment)
			.values({
				projectId,
				commitSha: randomUUID(),
				url: "https://queue-test.invalid",
				createdAt: new Date(createdAt.getTime() + offset),
				...overrides,
			})
			.returning();
		return deployment;
	}

	test("sandbox builds schedule separate branches but keep each branch FIFO", async () => {
		vi.stubEnv("BUILD_EXECUTOR", "sandbox");
		vi.stubEnv("BUILD_EXECUTOR_ORGANIZATIONS", organizationId);
		const first = await enqueue(0, { branch: "one" });
		const second = await enqueue(1, { branch: "two" });
		const blocked = await enqueue(2, { branch: "one" });
		expect((await findPendingDeployments(3)).map((d) => d.id)).toEqual([
			first.id,
			second.id,
		]);
		expect(await isNextDeployment(blocked.id)).toBe(false);
		vi.stubEnv("BUILD_EXECUTOR_ORGANIZATIONS", "other");
		expect(await isNextDeployment(second.id)).toBe(false);
	});

	test("only schedules the oldest pending deployment per project", async () => {
		const newest = await enqueue(2);
		const oldest = await enqueue(0);
		await enqueue(1);
		const independent = await enqueue(3, { projectId: otherProjectId });

		expect((await findPendingDeployments(2)).map(({ id }) => id)).toEqual([
			oldest.id,
			independent.id,
		]);
		expect(await isNextDeployment(newest.id)).toBe(false);
		expect(await isNextDeployment(oldest.id)).toBe(true);
	});

	test.each([
		DeploymentStatus.SYNCING,
		DeploymentStatus.BUILDING,
		DeploymentStatus.UPLOADING,
	])(
		"waits for a %s predecessor without blocking other projects",
		async (status) => {
			await enqueue(0, { status });
			const waiting = await enqueue(1);
			const independent = await enqueue(2, { projectId: otherProjectId });

			expect((await findPendingDeployments(1)).map(({ id }) => id)).toEqual([
				independent.id,
			]);
			expect(await isNextDeployment(waiting.id)).toBe(false);
		},
	);

	test.each([
		DeploymentStatus.SUCCESS,
		DeploymentStatus.FAILURE,
		DeploymentStatus.CANCELED,
	])("advances the queue after a predecessor becomes %s", async (status) => {
		const first = await enqueue(0);
		const next = await enqueue(1);
		expect(await isNextDeployment(next.id)).toBe(false);

		await db
			.update(tables.deployment)
			.set({ status })
			.where(eq(tables.deployment.id, first.id));

		expect((await findPendingDeployments(1)).map(({ id }) => id)).toEqual([
			next.id,
		]);
		expect(await isNextDeployment(next.id)).toBe(true);
		expect(await isNextDeployment(first.id)).toBe(false);
	});

	test("orders timestamp ties identically for polling and lock checks", async () => {
		const prefix = randomUUID();
		const second = await enqueue(0, { id: `${prefix}-b` });
		const first = await enqueue(0, { id: `${prefix}-a` });

		expect((await findPendingDeployments(1)).map(({ id }) => id)).toEqual([
			first.id,
		]);
		expect(await isNextDeployment(first.id)).toBe(true);
		expect(await isNextDeployment(second.id)).toBe(false);
	});

	test("serializes branches that share a project build directory", async () => {
		const first = await enqueue(0, { branch: "preview" });
		const second = await enqueue(1, { branch: "main" });

		expect((await findPendingDeployments(1)).map(({ id }) => id)).toEqual([
			first.id,
		]);
		expect(await isNextDeployment(second.id)).toBe(false);
	});

	test("rechecks a stale candidate after an older deployment is retried", async () => {
		const first = await enqueue(0, { status: DeploymentStatus.FAILURE });
		const candidate = await enqueue(1);
		expect((await findPendingDeployments(1))[0].id).toBe(candidate.id);

		await db
			.update(tables.deployment)
			.set({ status: DeploymentStatus.PENDING })
			.where(eq(tables.deployment.id, first.id));

		expect(await isNextDeployment(candidate.id)).toBe(false);
		expect(await isNextDeployment("missing-deployment")).toBe(false);
	});

	test("a newer job that wins the project lock yields to its predecessor", async () => {
		const userId = randomUUID();
		await db.insert(tables.user).values({
			id: userId,
			email: `${userId}@queue-test.invalid`,
		});
		try {
			const [repository] = await db
				.insert(tables.repository)
				.values({
					userId,
					githubId: -randomInt(1, 2147483647),
					name: "queue-test",
					fullName: "queue-test/queue-test",
					url: "https://queue-test.invalid",
					cloneUrl: "https://queue-test.invalid",
					sshUrl: "https://queue-test.invalid",
				})
				.returning();
			await db
				.update(tables.project)
				.set({ repositoryId: repository.id })
				.where(eq(tables.project.id, projectId));
			await enqueue(0);
			const newest = await enqueue(1);

			await processDeploymentJob({
				repositoryId: repository.id,
				commitSha: newest.commitSha,
				deploymentId: newest.id,
			});

			const deployment = await db.query.deployment.findFirst({
				where: { id: { eq: newest.id } },
			});
			expect(deployment?.status).toBe(DeploymentStatus.PENDING);
			expect(deployment?.startedAt).toBeNull();
			expect(runningDeployments.has(newest.id)).toBe(false);
			expect(
				await db.query.lock.findMany({
					where: {
						key: {
							in: [
								`deployment:${newest.id}`,
								getProjectBuildLockKey(projectId),
							],
						},
					},
				}),
			).toHaveLength(0);
		} finally {
			await db.delete(tables.user).where(eq(tables.user.id, userId));
		}
	});
});
