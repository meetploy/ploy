import { rm } from "fs/promises";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import { db, eq, tables } from "../../packages/db/src/index.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// Full end-to-end skew-protection test: builds the worker, uploads it under two
// deployment ids, and drives the real handler + internal resolver + Postgres over
// HTTP. Asserts on the `x-ploy-deployment-id` response header, which the handler
// sets to the *resolved* (post-pin) deployment.

describe("skew protection (e2e)", () => {
	const ctx = createE2EContext({
		testSuiteName: "skew-protection",
		projectDirname: import.meta.dirname,
	});

	const LATEST_ID = ctx.testConfig.deploymentId;
	const VALID_OLD_ID = `${ctx.testConfig.deploymentId}-valid-old`;
	const EXPIRED_ID = `${ctx.testConfig.deploymentId}-expired`;
	const DISABLED_ID = `${ctx.testConfig.deploymentId}-disabled`;

	function deploymentRow(id: string, createdAt: Date, skewProtection: boolean) {
		return {
			id,
			projectId: ctx.testConfig.projectId,
			commitSha: `${id}-sha`,
			branch: "main",
			sanitizedBranch: "main",
			url: `${ctx.testConfig.deploymentUrl}--${id}.ploy.localtest.me`,
			status: "success" as const,
			skewProtection,
			createdAt,
		};
	}

	beforeAll(async () => {
		await setupE2EServices(ctx);

		await rm(ctx.distDir, { recursive: true, force: true }).catch(() => {});
		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(result.success).toBe(true);

		// Upload the built worker under both servable deployment ids.
		for (const id of [LATEST_ID, VALID_OLD_ID]) {
			const upload = await uploadToS3(
				result.outputDir,
				ctx.testConfig.projectId,
				id,
				"dynamic",
			);
			expect(upload.success).toBe(true);
		}

		const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
		const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);

		// The latest deployment row is seeded by setupE2EServices; add the extras.
		// Expired/disabled rows are never served (the resolver 404s first), so they
		// need no S3 upload.
		await db
			.insert(tables.deployment)
			.values([
				deploymentRow(VALID_OLD_ID, oneHourAgo, true),
				deploymentRow(EXPIRED_ID, twentyFiveHoursAgo, true),
				deploymentRow(DISABLED_ID, oneHourAgo, false),
			])
			.onConflictDoNothing();
	}, 120000);

	afterAll(async () => {
		await db
			.delete(tables.deployment)
			.where(eq(tables.deployment.projectId, ctx.testConfig.projectId));
		await teardownE2EServices(ctx);
	});

	async function deploymentIdFor(path: string, headers?: HeadersInit) {
		const res = await fetch(`${ctx.testConfig.deploymentBaseUrl}${path}`, {
			headers,
		});
		return { status: res.status, id: res.headers.get("x-ploy-deployment-id") };
	}

	test("unpinned request resolves to the latest deployment", async () => {
		const res = await deploymentIdFor("/");
		expect(res.status).toBe(200);
		expect(res.id).toBe(LATEST_ID);
	}, 60000);

	test("?dpl pins to a valid older deployment", async () => {
		const res = await deploymentIdFor(`/?dpl=${VALID_OLD_ID}`);
		expect(res.status).toBe(200);
		expect(res.id).toBe(VALID_OLD_ID);
	}, 60000);

	test("x-deployment-id header pins to a valid older deployment", async () => {
		const res = await deploymentIdFor("/", { "x-deployment-id": VALID_OLD_ID });
		expect(res.status).toBe(200);
		expect(res.id).toBe(VALID_OLD_ID);
	}, 60000);

	test("pinning the latest deployment is a no-op", async () => {
		const res = await deploymentIdFor(`/?dpl=${LATEST_ID}`);
		expect(res.status).toBe(200);
		expect(res.id).toBe(LATEST_ID);
	}, 60000);

	test("expired pin returns 404", async () => {
		const res = await deploymentIdFor(`/?dpl=${EXPIRED_ID}`);
		expect(res.status).toBe(404);
	}, 60000);

	test("skew-protection-disabled pin returns 404", async () => {
		const res = await deploymentIdFor(`/?dpl=${DISABLED_ID}`);
		expect(res.status).toBe(404);
	}, 60000);

	test("unknown pin returns 404", async () => {
		const res = await deploymentIdFor("/?dpl=does-not-exist");
		expect(res.status).toBe(404);
	}, 60000);
});
