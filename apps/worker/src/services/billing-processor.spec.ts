import { Decimal } from "decimal.js";
import { afterAll, beforeEach, describe, expect, test } from "vitest";

import { db, eq, tables } from "@meetploy/db";

import { processLogBillingBatch } from "./billing-processor.js";

const ORG_A = "billtest-org-a";
const ORG_B = "billtest-org-b";
const PROJECT_A = "billtest-project-a";
const PROJECT_B = "billtest-project-b";
const DEPLOYMENT_A = "billtest-deployment-a";
const DEPLOYMENT_B = "billtest-deployment-b";

async function insertRequestLog(
	id: string,
	deploymentId: string,
	cpuTime: number,
): Promise<void> {
	await db.insert(tables.requestLog).values({
		id,
		deploymentId,
		method: "GET",
		path: "/",
		url: "https://example.test/",
		headers: {},
		statusCode: 200,
		cpuTime,
	});
}

async function insertLiveLog(id: string, deploymentId: string): Promise<void> {
	await db.insert(tables.liveLog).values({
		id,
		deploymentId,
		requestUrl: "https://example.test/",
		message: { message: "test" },
	});
}

async function credits(organizationId: string): Promise<Decimal> {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
		columns: { credits: true },
	});

	return new Decimal(org?.credits ?? "0");
}

async function seedOrg(
	orgId: string,
	projectId: string,
	deploymentId: string,
): Promise<void> {
	await db
		.insert(tables.organization)
		.values({ id: orgId, name: orgId, credits: "1000" });
	await db.insert(tables.project).values({
		id: projectId,
		name: projectId,
		organizationId: orgId,
		deploymentUrl: `${projectId}.example.test`,
	});
	await db.insert(tables.deployment).values({
		id: deploymentId,
		projectId,
		commitSha: "abc123",
		commitMessage: "test",
		branch: "main",
		sanitizedBranch: "main",
		url: `${projectId}.example.test`,
	});
}

async function cleanup(): Promise<void> {
	await db.delete(tables.requestLog);
	await db.delete(tables.liveLog);

	for (const [org, project, deployment] of [
		[ORG_A, PROJECT_A, DEPLOYMENT_A],
		[ORG_B, PROJECT_B, DEPLOYMENT_B],
	]) {
		await db
			.delete(tables.deployment)
			.where(eq(tables.deployment.id, deployment));
		await db.delete(tables.project).where(eq(tables.project.id, project));
		await db.delete(tables.organization).where(eq(tables.organization.id, org));
	}
}

describe("log billing", () => {
	beforeEach(async () => {
		await cleanup();
		await seedOrg(ORG_A, PROJECT_A, DEPLOYMENT_A);
		await seedOrg(ORG_B, PROJECT_B, DEPLOYMENT_B);
	});

	afterAll(async () => {
		await cleanup();
	});

	test("bills each row exactly once", async () => {
		await insertRequestLog("bill-1", DEPLOYMENT_A, 100);

		const before = await credits(ORG_A);
		const first = await processLogBillingBatch(1000);

		expect(first.requestLogsProcessed).toBe(1);
		const afterFirst = await credits(ORG_A);
		expect(afterFirst.lessThan(before)).toBe(true);

		// Second pass must find nothing and must not charge again.
		const second = await processLogBillingBatch(1000);
		expect(second.requestLogsProcessed).toBe(0);
		expect((await credits(ORG_A)).equals(afterFirst)).toBe(true);
	});

	test("charges each organization in a mixed batch", async () => {
		await insertRequestLog("bill-2", DEPLOYMENT_A, 100);
		await insertRequestLog("bill-3", DEPLOYMENT_B, 100);

		const beforeA = await credits(ORG_A);
		const beforeB = await credits(ORG_B);

		const stats = await processLogBillingBatch(1000);

		expect(stats.requestLogsProcessed).toBe(2);
		expect(stats.organizationsUpdated).toBe(2);
		expect((await credits(ORG_A)).lessThan(beforeA)).toBe(true);
		expect((await credits(ORG_B)).lessThan(beforeB)).toBe(true);
	});

	test("bills request and live logs in the same batch", async () => {
		await insertRequestLog("bill-request", DEPLOYMENT_A, 100);
		await insertLiveLog("bill-live", DEPLOYMENT_A);

		const before = await credits(ORG_A);
		const stats = await processLogBillingBatch(1000);

		expect(stats.requestLogsProcessed).toBe(1);
		expect(stats.liveLogsProcessed).toBe(1);
		expect(stats.organizationsUpdated).toBe(1);
		expect((await credits(ORG_A)).lessThan(before)).toBe(true);
	});

	test("marks rows billed", async () => {
		await insertRequestLog("bill-4", DEPLOYMENT_A, 50);

		await processLogBillingBatch(1000);

		const row = await db.query.requestLog.findFirst({
			where: { id: { eq: "bill-4" } },
			columns: { billedAt: true },
		});

		expect(row?.billedAt).toBeDefined();
		expect(row?.billedAt).not.toBeNull();
	});

	test("does not stall on rows whose deployment is gone", async () => {
		// request_log.deployment_id has no FK, so orphans are reachable. They must
		// be marked billed rather than re-read on every run forever.
		await insertRequestLog("bill-orphan", "deployment-that-does-not-exist", 10);
		await insertRequestLog("bill-5", DEPLOYMENT_A, 10);

		const stats = await processLogBillingBatch(1000);
		expect(stats.requestLogsProcessed).toBe(2);

		const orphan = await db.query.requestLog.findFirst({
			where: { id: { eq: "bill-orphan" } },
			columns: { billedAt: true },
		});
		expect(orphan?.billedAt).not.toBeNull();

		const second = await processLogBillingBatch(1000);
		expect(second.requestLogsProcessed).toBe(0);
	});

	test("reports hasMore when the batch fills up", async () => {
		await insertRequestLog("bill-6", DEPLOYMENT_A, 10);
		await insertRequestLog("bill-7", DEPLOYMENT_A, 10);

		const stats = await processLogBillingBatch(2);

		expect(stats.requestLogsProcessed).toBe(2);
		expect(stats.hasMore).toBe(true);
	});
});
