import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db, DeploymentStatus, eq, ProjectKind, tables } from "@meetploy/db";

import { resolveRoutes } from "./resolve.js";

// Integration test: exercises the /deployment-resolver/resolve route and the
// real skew-protection query path against Postgres (no mocks). Complements the
// mocked unit spec in services/deployment-resolver.spec.ts.

const app = new OpenAPIHono();
app.route("/deployment-resolver", resolveRoutes);

const ORG_ID = "skew-int-org";
const PROJECT_ID = "skew-int-project";
const OTHER_PROJECT_ID = "skew-int-other-project";
const BASE_URL = "skew-int-primary";
const OTHER_BASE_URL = "skew-int-other";
const HOST = `${BASE_URL}.ploy.localtest.me`;

const LATEST_ID = "skew-int-latest";
const VALID_OLD_ID = "skew-int-valid-old";
const EXPIRED_ID = "skew-int-expired";
const DISABLED_ID = "skew-int-disabled";
const PENDING_ID = "skew-int-pending";
const OTHER_PROJECT_DEP_ID = "skew-int-other-dep";

function deploymentRow(overrides: {
	id: string;
	projectId?: string;
	status?: DeploymentStatus;
	skewProtection?: boolean;
	createdAt?: Date;
}) {
	return {
		projectId: PROJECT_ID,
		commitSha: `${overrides.id}-sha`,
		branch: "main",
		sanitizedBranch: "main",
		url: `${BASE_URL}--${overrides.id}.ploy.localtest.me`,
		status: DeploymentStatus.SUCCESS,
		...overrides,
	};
}

async function resolve(pin?: string): Promise<Response> {
	const query = pin
		? `?url=${encodeURIComponent(HOST)}&pin=${encodeURIComponent(pin)}`
		: `?url=${encodeURIComponent(HOST)}`;
	return await app.request(`/deployment-resolver/resolve${query}`);
}

describe("deployment-resolver /resolve — skew protection (integration)", () => {
	beforeAll(async () => {
		// Bypass the resolver's SWR/target caches so every call reads fresh.
		process.env.E2E_TEST = "true";

		await db
			.insert(tables.organization)
			.values({ id: ORG_ID, name: "Skew Integration Org" })
			.onConflictDoNothing();

		await db
			.insert(tables.project)
			.values([
				{
					id: PROJECT_ID,
					organizationId: ORG_ID,
					name: "Skew Integration Project",
					kind: ProjectKind.DYNAMIC,
					deploymentUrl: BASE_URL,
					latestDeploymentId: LATEST_ID,
				},
				{
					id: OTHER_PROJECT_ID,
					organizationId: ORG_ID,
					name: "Skew Integration Other Project",
					kind: ProjectKind.DYNAMIC,
					deploymentUrl: OTHER_BASE_URL,
					latestDeploymentId: OTHER_PROJECT_DEP_ID,
				},
			])
			.onConflictDoNothing();

		const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
		const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);

		await db
			.insert(tables.deployment)
			.values([
				deploymentRow({ id: LATEST_ID }),
				deploymentRow({ id: VALID_OLD_ID, createdAt: oneHourAgo }),
				deploymentRow({ id: EXPIRED_ID, createdAt: twentyFiveHoursAgo }),
				deploymentRow({ id: DISABLED_ID, skewProtection: false }),
				deploymentRow({ id: PENDING_ID, status: DeploymentStatus.PENDING }),
				deploymentRow({
					id: OTHER_PROJECT_DEP_ID,
					projectId: OTHER_PROJECT_ID,
				}),
			])
			.onConflictDoNothing();
	});

	afterAll(async () => {
		await db
			.delete(tables.deployment)
			.where(eq(tables.deployment.projectId, PROJECT_ID));
		await db
			.delete(tables.deployment)
			.where(eq(tables.deployment.projectId, OTHER_PROJECT_ID));
		await db.delete(tables.project).where(eq(tables.project.id, PROJECT_ID));
		await db
			.delete(tables.project)
			.where(eq(tables.project.id, OTHER_PROJECT_ID));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, ORG_ID));
	});

	it("resolves to the latest deployment without a pin", async () => {
		const res = await resolve();
		expect(res.status).toBe(200);
		const body = (await res.json()) as { deploymentId: string };
		expect(body.deploymentId).toBe(LATEST_ID);
	});

	it("resolves to a valid recent pinned deployment", async () => {
		const res = await resolve(VALID_OLD_ID);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { deploymentId: string };
		expect(body.deploymentId).toBe(VALID_OLD_ID);
	});

	it("is a no-op when the pin equals the latest deployment", async () => {
		const res = await resolve(LATEST_ID);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { deploymentId: string };
		expect(body.deploymentId).toBe(LATEST_ID);
	});

	it("returns 404 for an unknown pin", async () => {
		const res = await resolve("does-not-exist");
		expect(res.status).toBe(404);
	});

	it("returns 404 when pinning a deployment from another project", async () => {
		const res = await resolve(OTHER_PROJECT_DEP_ID);
		expect(res.status).toBe(404);
	});

	it("returns 404 when the pinned deployment has skew protection disabled", async () => {
		const res = await resolve(DISABLED_ID);
		expect(res.status).toBe(404);
	});

	it("returns 404 when the pinned deployment is not successful", async () => {
		const res = await resolve(PENDING_ID);
		expect(res.status).toBe(404);
	});

	it("returns 404 when the pinned deployment is older than the max age", async () => {
		const res = await resolve(EXPIRED_ID);
		expect(res.status).toBe(404);
	});
});
