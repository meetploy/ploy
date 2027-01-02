import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { resolveRuntimeDeployment } from "@/services/deployment-resolver.js";

import { db, DeploymentStatus, eq, ProjectKind, tables } from "@meetploy/db";
import { MAX_LOG_FIELD_CHARS, sanitizeBranchForUrl } from "@meetploy/shared";

import { resolveRoutes } from "./resolve.js";

// Integration test: exercises the /deployment-resolver/resolve route and the
// real skew-protection query path against Postgres (no mocks). Complements the
// mocked unit spec in services/deployment-resolver.spec.ts.

const app = new OpenAPIHono();
app.route("/deployment-resolver", resolveRoutes);

const ORG_ID = "skew-int-org";
const PROJECT_ID = "skew-int-project";
const OTHER_PROJECT_ID = "skew-int-other-project";
const OPTOUT_PROJECT_ID = "skew-int-optout-project";

const BASE_URL = "skew-int-primary";
const OTHER_BASE_URL = "skew-int-other";
const OPTOUT_BASE_URL = "skew-int-optout";
const HOST = `${BASE_URL}.ploy.localtest.me`;
const OPTOUT_HOST = `${OPTOUT_BASE_URL}.ploy.localtest.me`;

const LATEST_ID = "skew-int-latest";
const VALID_OLD_ID = "skew-int-valid-old";
const EXPIRED_ID = "skew-int-expired";
const DISABLED_ID = "skew-int-disabled";
const PENDING_ID = "skew-int-pending";
const BUILDING_BRANCH_ID = "skew-int-building-branch";
const SYNCING_ID = "skew-int-syncing";
const BUILDING_ID = "skew-int-building";
const UPLOADING_ID = "skew-int-uploading";
const FAILED_ID = "skew-int-failed";
const TRANSITION_ID = "skew-int-transition";
const FEATURE_ID = "skew-int-feature";
const SAME_SLUG_ID = "skew-int-same-slug";
const SHA_ID = "skew-int-sha-dep";
// A SHA/commit URL: host without the platform suffix, containing `--`.
const SHA_URL = "skew-int-sha--c0mmit1";
const SHA_HOST = `${SHA_URL}.ploy.localtest.me`;
const OTHER_PROJECT_DEP_ID = "skew-int-other-dep";
const OPTOUT_LATEST_ID = "skew-int-optout-latest";
const OPTOUT_PINNABLE_ID = "skew-int-optout-pinnable";

function deploymentRow(overrides: {
	id: string;
	projectId?: string;
	kind?: ProjectKind;
	status?: DeploymentStatus;
	skewProtection?: boolean;
	createdAt?: Date;
	branch?: string;
	sanitizedBranch?: string;
	url?: string;
}) {
	const branch = overrides.sanitizedBranch ?? "main";
	return {
		projectId: PROJECT_ID,
		commitSha: `${overrides.id}-sha`,
		branch,
		sanitizedBranch: branch,
		url: `skew-int--${overrides.id}`,
		status: DeploymentStatus.SUCCESS,
		...overrides,
	};
}

async function resolveHost(host: string, pin?: string): Promise<Response> {
	const query = pin
		? `?url=${encodeURIComponent(host)}&pin=${encodeURIComponent(pin)}`
		: `?url=${encodeURIComponent(host)}`;
	return await app.request(`/deployment-resolver/resolve${query}`);
}

const resolve = (pin?: string) => resolveHost(HOST, pin);

describe("deployment-resolver /resolve — skew protection (integration)", () => {
	beforeAll(async () => {
		// Bypass the resolver's SWR/target caches so every call reads fresh.
		vi.stubEnv("E2E_TEST", "true");
		vi.stubEnv("UI_URL", "http://localhost:3002");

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
				{
					id: OPTOUT_PROJECT_ID,
					organizationId: ORG_ID,
					name: "Skew Integration Opt-out Project",
					kind: ProjectKind.DYNAMIC,
					deploymentUrl: OPTOUT_BASE_URL,
					latestDeploymentId: OPTOUT_LATEST_ID,
				},
			])
			.onConflictDoNothing();

		const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
		const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);

		await db
			.insert(tables.deployment)
			.values([
				deploymentRow({ id: LATEST_ID }),
				deploymentRow({
					id: VALID_OLD_ID,
					kind: ProjectKind.STATIC,
					createdAt: oneHourAgo,
				}),
				deploymentRow({ id: EXPIRED_ID, createdAt: twentyFiveHoursAgo }),
				deploymentRow({ id: DISABLED_ID, skewProtection: false }),
				deploymentRow({ id: PENDING_ID, status: DeploymentStatus.PENDING }),
				deploymentRow({
					id: BUILDING_BRANCH_ID,
					status: DeploymentStatus.PENDING,
					sanitizedBranch: "building",
				}),
				deploymentRow({ id: SYNCING_ID, status: DeploymentStatus.SYNCING }),
				deploymentRow({ id: BUILDING_ID, status: DeploymentStatus.BUILDING }),
				deploymentRow({ id: UPLOADING_ID, status: DeploymentStatus.UPLOADING }),
				deploymentRow({ id: FAILED_ID, status: DeploymentStatus.FAILURE }),
				deploymentRow({ id: TRANSITION_ID, status: DeploymentStatus.PENDING }),
				deploymentRow({ id: FEATURE_ID, sanitizedBranch: "feature" }),
				deploymentRow({
					id: SAME_SLUG_ID,
					branch: "main-",
					sanitizedBranch: sanitizeBranchForUrl("main-"),
					createdAt: oneHourAgo,
				}),
				// Resolved via its exact SHA/commit URL (immutable).
				deploymentRow({ id: SHA_ID, createdAt: oneHourAgo, url: SHA_URL }),
				deploymentRow({
					id: OTHER_PROJECT_DEP_ID,
					projectId: OTHER_PROJECT_ID,
				}),
				// Opt-out project: latest deployment has skew protection disabled.
				deploymentRow({
					id: OPTOUT_LATEST_ID,
					projectId: OPTOUT_PROJECT_ID,
					skewProtection: false,
				}),
				deploymentRow({
					id: OPTOUT_PINNABLE_ID,
					projectId: OPTOUT_PROJECT_ID,
					createdAt: oneHourAgo,
				}),
			])
			.onConflictDoNothing();
	});

	afterAll(async () => {
		for (const projectId of [PROJECT_ID, OTHER_PROJECT_ID, OPTOUT_PROJECT_ID]) {
			await db
				.delete(tables.deployment)
				.where(eq(tables.deployment.projectId, projectId));
			await db.delete(tables.project).where(eq(tables.project.id, projectId));
		}
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, ORG_ID));
		vi.unstubAllEnvs();
	});

	it("falls back to the project kind for a legacy deployment", async () => {
		const res = await resolve();
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({
			deploymentId: LATEST_ID,
			projectKind: ProjectKind.DYNAMIC,
		});
		expect(body).not.toHaveProperty("deploymentKind");
	});

	it("keeps old-builder worker preflight and runtime dynamic without a recorded kind", async () => {
		const response = await app.request(
			`/deployment-resolver/preflight/${PROJECT_ID}/${UPLOADING_ID}`,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			deploymentId: UPLOADING_ID,
			projectKind: ProjectKind.DYNAMIC,
		});
		expect(
			(await resolveRuntimeDeployment(PROJECT_ID, LATEST_ID)).projectKind,
		).toBe(ProjectKind.DYNAMIC);
	});

	it("keeps the legacy branch and commit kind while honoring a stamped deployment", async () => {
		const branchHost = `${BASE_URL}---feature.ploy.localtest.me`;
		const commitHost = `skew-int--${FEATURE_ID}.ploy.localtest.me`;
		for (const host of [branchHost, commitHost]) {
			expect(await (await resolveHost(host)).json()).toMatchObject({
				deploymentId: FEATURE_ID,
				projectKind: ProjectKind.DYNAMIC,
			});
		}
		await db
			.update(tables.deployment)
			.set({ kind: ProjectKind.STATIC })
			.where(eq(tables.deployment.id, FEATURE_ID));
		try {
			for (const host of [branchHost, commitHost]) {
				expect(await (await resolveHost(host)).json()).toMatchObject({
					deploymentId: FEATURE_ID,
					projectKind: ProjectKind.STATIC,
					deploymentKind: ProjectKind.STATIC,
				});
			}
			expect(await (await resolve()).json()).toMatchObject({
				deploymentId: LATEST_ID,
				projectKind: ProjectKind.DYNAMIC,
			});
		} finally {
			await db
				.update(tables.deployment)
				.set({ kind: null })
				.where(eq(tables.deployment.id, FEATURE_ID));
		}
	});

	it("keeps recorded worker previews dynamic when the project is static", async () => {
		await db
			.update(tables.project)
			.set({ kind: ProjectKind.STATIC })
			.where(eq(tables.project.id, PROJECT_ID));
		await db
			.update(tables.deployment)
			.set({ kind: ProjectKind.DYNAMIC })
			.where(eq(tables.deployment.id, FEATURE_ID));
		try {
			for (const host of [
				`${BASE_URL}---feature.ploy.localtest.me`,
				`skew-int--${FEATURE_ID}.ploy.localtest.me`,
			]) {
				expect(await (await resolveHost(host)).json()).toMatchObject({
					deploymentId: FEATURE_ID,
					projectKind: ProjectKind.DYNAMIC,
					deploymentKind: ProjectKind.DYNAMIC,
				});
			}
			const legacy = await (await resolve()).json();
			expect(legacy).toMatchObject({
				deploymentId: LATEST_ID,
				projectKind: ProjectKind.STATIC,
			});
			expect(legacy).not.toHaveProperty("deploymentKind");
		} finally {
			await db
				.update(tables.deployment)
				.set({ kind: null })
				.where(eq(tables.deployment.id, FEATURE_ID));
			await db
				.update(tables.project)
				.set({ kind: ProjectKind.DYNAMIC })
				.where(eq(tables.project.id, PROJECT_ID));
		}
	});

	it("returns the platform log line cap, defaulting when unset", async () => {
		vi.stubEnv("LOG_LINE_MAX_CHARS", undefined);
		const defaultBody = (await (await resolve()).json()) as {
			maxLogLineChars: number;
		};
		expect(defaultBody.maxLogLineChars).toBe(MAX_LOG_FIELD_CHARS);

		vi.stubEnv("LOG_LINE_MAX_CHARS", "200");
		const configuredBody = (await (await resolve()).json()) as {
			maxLogLineChars: number;
		};
		expect(configuredBody.maxLogLineChars).toBe(200);
	});

	it("uses the pinned deployment's kind across a production kind change", async () => {
		const res = await resolve(VALID_OLD_ID);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			deploymentId: VALID_OLD_ID,
			projectKind: ProjectKind.STATIC,
			deploymentKind: ProjectKind.STATIC,
		});
	});

	it("uses the deployment's own kind for runtime deliveries", async () => {
		const result = await resolveRuntimeDeployment(PROJECT_ID, VALID_OLD_ID);
		expect(result.projectKind).toBe(ProjectKind.STATIC);
		expect(result.deploymentKind).toBe(ProjectKind.STATIC);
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

	it("returns 404 when pinning a deployment from another branch", async () => {
		// The production host resolves to the default (main) branch; a pin to a
		// preview-branch build must not be served under it.
		const res = await resolve(FEATURE_ID);
		expect(res.status).toBe(404);
	});

	it("returns 404 when pinning another branch with the same slug", async () => {
		expect(sanitizeBranchForUrl("main-")).toBe("main");
		const res = await resolve(SAME_SLUG_ID);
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

	it("ignores the pin when the resolved deployment opted out of skew protection", async () => {
		const res = await resolveHost(OPTOUT_HOST, OPTOUT_PINNABLE_ID);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { deploymentId: string };
		expect(body.deploymentId).toBe(OPTOUT_LATEST_ID);
	});

	it("ignores the pin on an immutable SHA/commit URL", async () => {
		// The SHA URL already pins its exact deployment; a pin must not override it.
		const res = await resolveHost(SHA_HOST, VALID_OLD_ID);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { deploymentId: string };
		expect(body.deploymentId).toBe(SHA_ID);
	});

	it.each([PENDING_ID, SYNCING_ID, BUILDING_ID, UPLOADING_ID])(
		"returns a building page target for in-progress commit %s",
		async (deploymentId) => {
			const res = await resolveHost(
				`skew-int--${deploymentId}.ploy.localtest.me`,
			);
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({
				projectId: PROJECT_ID,
				organizationId: ORG_ID,
				building: {
					buildUrl: `http://localhost:3002/dashboard/${ORG_ID}/${PROJECT_ID}/deployments/${deploymentId}`,
				},
			});
		},
	);

	it("returns a building page target for a branch with no successful deployment", async () => {
		const res = await resolveHost(`${BASE_URL}---building.ploy.localtest.me`);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			building: {
				buildUrl: `http://localhost:3002/dashboard/${ORG_ID}/${PROJECT_ID}/deployments/${BUILDING_BRANCH_ID}`,
			},
		});
	});

	it("resolves the commit normally once its build succeeds", async () => {
		const host = `skew-int--${TRANSITION_ID}.ploy.localtest.me`;
		expect(await (await resolveHost(host)).json()).toHaveProperty("building");
		await db
			.update(tables.deployment)
			.set({ status: DeploymentStatus.SUCCESS })
			.where(eq(tables.deployment.id, TRANSITION_ID));
		const res = await resolveHost(host);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ deploymentId: TRANSITION_ID });
	});

	it("keeps failed and unknown commits on the 404 path", async () => {
		expect(
			(await resolveHost(`skew-int--${FAILED_ID}.ploy.localtest.me`)).status,
		).toBe(404);
		expect(
			(await resolveHost("skew-int--unknown.ploy.localtest.me")).status,
		).toBe(404);
	});

	it("includes web analytics only while the project enables it", async () => {
		expect(await (await resolve()).json()).not.toHaveProperty("webAnalytics");
		const siteToken = `wa_${"r".repeat(32)}`;
		await db.insert(tables.webAnalyticsSite).values({
			projectId: PROJECT_ID,
			enabled: true,
			autoInject: false,
			siteToken,
		});
		try {
			expect(await (await resolve()).json()).toMatchObject({
				webAnalytics: { siteToken, autoInject: false },
			});
			await db
				.update(tables.webAnalyticsSite)
				.set({ enabled: false })
				.where(eq(tables.webAnalyticsSite.projectId, PROJECT_ID));
			expect(await (await resolve()).json()).not.toHaveProperty("webAnalytics");
		} finally {
			await db
				.delete(tables.webAnalyticsSite)
				.where(eq(tables.webAnalyticsSite.projectId, PROJECT_ID));
		}
	});
});
