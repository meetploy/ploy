import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { db, DeploymentStatus, eq, ProjectKind, tables } from "@meetploy/db";

import { resolveRoutes } from "./resolve.js";

const app = new OpenAPIHono();
app.route("/deployment-resolver", resolveRoutes);
const projectId = "static-skew-project";
const otherProjectId = "static-skew-other";
const orgId = "static-skew-org";
const host = `${projectId}.ploy.localtest.me`;
const now = Date.now();

function deployment(name: string, minutesAgo: number) {
	return {
		id: `static-skew-${name}`,
		projectId,
		kind: ProjectKind.STATIC,
		commitSha: name,
		url: `${projectId}--${name}`,
		branch: "release/v1",
		sanitizedBranch: "release-v1",
		status: DeploymentStatus.SUCCESS,
		createdAt: new Date(now - minutesAgo * 60_000),
	};
}

const previous = deployment("previous", 60);
const current = deployment("current", 5);

async function resolve(url = host, pin?: string) {
	const params = new URLSearchParams({ url });
	if (pin) {
		params.set("pin", pin);
	}
	const res = await app.request(`/deployment-resolver/resolve?${params}`);
	expect(res.status).toBe(200);
	return (await res.json()) as {
		deploymentId: string;
		staticAssetFallback?: { deploymentId: string; expiresAt: number };
	};
}

describe("static asset skew protection", () => {
	beforeAll(async () => {
		vi.stubEnv("E2E_TEST", "true");
		vi.stubEnv("PLOY_SKEW_MAX_AGE_MS", "86400000");
		await db.insert(tables.organization).values({ id: orgId, name: orgId });
		await db.insert(tables.project).values(
			[projectId, otherProjectId].map((id) => ({
				id,
				name: id,
				organizationId: orgId,
				kind: ProjectKind.STATIC,
				deploymentUrl: id,
				latestDeploymentId: id === projectId ? current.id : null,
			})),
		);
		await db.insert(tables.deployment).values([
			deployment("older", 90),
			previous,
			current,
			{ ...deployment("other", 20), projectId: otherProjectId },
			{ ...deployment("preview", 15), branch: "release-v1" },
			{ ...deployment("failed", 10), status: DeploymentStatus.FAILURE },
			// Simulate a production rollback: the newer build must not leak.
			deployment("newer", 1),
		]);
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		for (const id of [projectId, otherProjectId]) {
			await db
				.delete(tables.deployment)
				.where(eq(tables.deployment.projectId, id));
			await db.delete(tables.project).where(eq(tables.project.id, id));
		}
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, orgId));
	});

	it("selects only the preceding success on the same project and exact branch", async () => {
		expect(await resolve()).toMatchObject({
			deploymentId: current.id,
			staticAssetFallback: {
				deploymentId: previous.id,
				expiresAt: previous.createdAt.getTime() + 86400000,
			},
		});
	});

	it.each([current.id, previous.id])(
		"never borrows files when %s has no recorded kind",
		async (id) => {
			await db
				.update(tables.deployment)
				.set({ kind: null })
				.where(eq(tables.deployment.id, id));
			try {
				const result = await resolve();
				expect(result).toMatchObject({
					deploymentId: current.id,
					projectKind: ProjectKind.STATIC,
				});
				expect(result.staticAssetFallback).toBeUndefined();
			} finally {
				await db
					.update(tables.deployment)
					.set({ kind: ProjectKind.STATIC })
					.where(eq(tables.deployment.id, id));
			}
		},
	);

	it("keeps explicit pins and immutable URLs exact", async () => {
		for (const result of [
			await resolve(host, current.id),
			await resolve(host, previous.id),
			await resolve(`${current.url}.ploy.localtest.me`),
		]) {
			expect(result.staticAssetFallback).toBeUndefined();
		}
	});

	it("respects the configured skew window", async () => {
		vi.stubEnv("PLOY_SKEW_MAX_AGE_MS", "1800000");
		try {
			expect((await resolve()).staticAssetFallback).toBeUndefined();
		} finally {
			vi.stubEnv("PLOY_SKEW_MAX_AGE_MS", "86400000");
		}
	});

	it.each([current.id, previous.id])(
		"does not reach past an opt-out on %s",
		async (id) => {
			await db
				.update(tables.deployment)
				.set({ skewProtection: false })
				.where(eq(tables.deployment.id, id));
			try {
				expect((await resolve()).staticAssetFallback).toBeUndefined();
			} finally {
				await db
					.update(tables.deployment)
					.set({ skewProtection: true })
					.where(eq(tables.deployment.id, id));
			}
		},
	);
});
