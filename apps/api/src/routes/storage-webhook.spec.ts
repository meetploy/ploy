import { createHmac, randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import { db, eq, RepositoryProvider, tables } from "@meetploy/db";

import { storageWebhook } from "./storage-webhook.js";

const originalSecret = process.env.PIERRE_WEBHOOK_SECRET;
const secret = "storage-webhook-secret";
const key = randomUUID().slice(0, 8);
const userId = `sw-user-${key}`;
const organizationId = `sw-org-${key}`;
const storageRepoId = `${organizationId}/app`;
let repositoryId: string;
let projectId: string;

function sign(body: string, timestamp = Math.floor(Date.now() / 1000)) {
	const signature = createHmac("sha256", secret)
		.update(`${String(timestamp)}.${body}`)
		.digest("hex");
	return `t=${String(timestamp)},sha256=${signature}`;
}

async function deliver(
	payload: unknown,
	options: { event?: string; signature?: string } = {},
) {
	const body = JSON.stringify(payload);
	return await storageWebhook.request("/webhook", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-pierre-event": options.event ?? "push",
			"x-pierre-signature": options.signature ?? sign(body),
		},
		body,
	});
}

function pushPayload(ref: string, after: string) {
	return {
		repository: {
			id: storageRepoId,
			url: `https://git.example/${storageRepoId}.git`,
		},
		ref,
		before: "0".repeat(40),
		after,
		customer_id: "customer",
		pushed_at: new Date().toISOString(),
	};
}

async function deploymentsFor(sha: string) {
	return await db.query.deployment.findMany({
		where: { projectId: { eq: projectId }, commitSha: { eq: sha } },
	});
}

beforeAll(async () => {
	await db.insert(tables.user).values({
		id: userId,
		name: "Webhook Tester",
		email: `${userId}@example.com`,
		emailVerified: true,
	});
	await db.insert(tables.organization).values({
		id: organizationId,
		name: "Webhook Org",
	});
	const [repository] = await db
		.insert(tables.repository)
		.values({
			provider: RepositoryProvider.PLOY,
			name: "app",
			fullName: storageRepoId,
			private: true,
			url: `https://git.example/${storageRepoId}.git`,
			cloneUrl: `https://git.example/${storageRepoId}.git`,
			userId,
			organizationId,
			storageRepoId,
		})
		.returning();
	repositoryId = repository.id;
	const [project] = await db
		.insert(tables.project)
		.values({
			name: `webhook-app-${key}`,
			organizationId,
			repositoryId,
			deploymentUrl: `webhook-app-${key}`,
		})
		.returning();
	projectId = project.id;
});

afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
});

afterEach(() => {
	if (originalSecret === undefined) {
		delete process.env.PIERRE_WEBHOOK_SECRET;
	} else {
		process.env.PIERRE_WEBHOOK_SECRET = originalSecret;
	}
});

describe("storage webhook", () => {
	test("fails closed without a webhook secret", async () => {
		delete process.env.PIERRE_WEBHOOK_SECRET;
		const response = await deliver(
			pushPayload("refs/heads/main", "a".repeat(40)),
		);
		expect(response.status).toBe(503);
	});

	test("rejects invalid signatures", async () => {
		process.env.PIERRE_WEBHOOK_SECRET = secret;
		const response = await deliver(
			pushPayload("refs/heads/main", "a".repeat(40)),
			{
				signature: `t=${String(Math.floor(Date.now() / 1000))},sha256=${"0".repeat(64)}`,
			},
		);
		expect(response.status).toBe(400);
	});

	test("creates one deployment per push and ignores redeliveries", async () => {
		process.env.PIERRE_WEBHOOK_SECRET = secret;
		const sha = "b".repeat(40);

		const first = await deliver(pushPayload("refs/heads/feature", sha));
		expect(first.status).toBe(200);
		await expect(first.json()).resolves.toMatchObject({
			status: "processed",
			deployments: 1,
		});
		const deployments = await deploymentsFor(sha);
		expect(deployments).toHaveLength(1);
		expect(deployments[0].branch).toBe("feature");

		const again = await deliver(pushPayload("refs/heads/feature", sha));
		await expect(again.json()).resolves.toEqual({ status: "duplicate" });
		expect(await deploymentsFor(sha)).toHaveLength(1);
	});

	test("ignores tags, deletions and unknown repositories", async () => {
		process.env.PIERRE_WEBHOOK_SECRET = secret;
		const tag = await deliver(pushPayload("refs/tags/v1", "c".repeat(40)));
		await expect(tag.json()).resolves.toMatchObject({ status: "ignored" });
		expect(await deploymentsFor("c".repeat(40))).toHaveLength(0);

		const deletion = await deliver(
			pushPayload("refs/heads/old", "0".repeat(40)),
		);
		await expect(deletion.json()).resolves.toMatchObject({ status: "ignored" });

		const unknown = await deliver({
			...pushPayload("refs/heads/main", "d".repeat(40)),
			repository: { id: `nobody-${key}/nothing` },
		});
		await expect(unknown.json()).resolves.toEqual({ status: "ignored" });
	});

	test("ignores pushes while an import is running", async () => {
		process.env.PIERRE_WEBHOOK_SECRET = secret;
		await db
			.update(tables.repository)
			.set({ syncEnabled: false })
			.where(eq(tables.repository.id, repositoryId));
		const sha = "e".repeat(40);
		const response = await deliver(pushPayload("refs/heads/feature", sha));
		await expect(response.json()).resolves.toMatchObject({ status: "ignored" });
		expect(await deploymentsFor(sha)).toHaveLength(0);
		await db
			.update(tables.repository)
			.set({ syncEnabled: true })
			.where(eq(tables.repository.id, repositoryId));
	});
});
