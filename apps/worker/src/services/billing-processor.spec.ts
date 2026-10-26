import { Decimal } from "decimal.js";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import { db, eq, OrganizationPlan, sql, tables } from "@meetploy/db";
import { persistAIUsage } from "@meetploy/tools";

import {
	processLogBillingBatch,
	processInternalUsageBilling,
	refreshUsageLimits,
} from "./billing-processor.js";

import type { AIUsageEvent } from "@meetploy/shared";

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
	await db.execute(
		sql`delete from internal_usage_log where organization_id in (${ORG_A}, ${ORG_B})`,
	);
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
	test("concurrent log batches cannot bill the same record twice", async () => {
		await insertRequestLog("bill-concurrent", DEPLOYMENT_A, 100);
		const results = await Promise.all([
			processLogBillingBatch(1000),
			processLogBillingBatch(1000),
		]);
		expect(
			results.reduce((sum, result) => sum + result.requestLogsProcessed, 0),
		).toBe(1);
	});

	test("bills deploymentless AI once across redelivery and concurrent workers", async () => {
		const event = aiEvent("ai-project-only");
		await Promise.all([persistAIUsage(event), persistAIUsage(event)]);
		const results = await Promise.all([
			processInternalUsageBilling(ORG_A, 1000),
			processInternalUsageBilling(ORG_A, 1000),
		]);
		expect(
			results.reduce(
				(sum, result) => sum + result.internalUsageLogsProcessed,
				0,
			),
		).toBe(1);
		expect((await credits(ORG_A)).toString()).toBe("999.75");
		const row = await db.query.internalUsageLog.findFirst({
			where: { id: event.id },
		});
		expect(row?.userId).toBeNull();
		await persistAIUsage(event);
		expect(
			(await processInternalUsageBilling(ORG_A, 1000))
				.internalUsageLogsProcessed,
		).toBe(0);
		expect((await credits(ORG_A)).toString()).toBe("999.75");
	});

	test("charges new AI inference only through usage while preserving historical live-log charges", async () => {
		const event = { ...aiEvent("ai-deployment"), deploymentId: DEPLOYMENT_A };
		await persistAIUsage(event);
		await persistAIUsage(event);
		const live = await db.query.liveLog.findFirst({ where: { id: event.id } });
		expect(live?.price).toBeNull();
		await processInternalUsageBilling(ORG_A, 1000);
		expect((await credits(ORG_A)).toString()).toBe("999.75");
		await db.insert(tables.liveLog).values({
			id: "historic-ai",
			deploymentId: DEPLOYMENT_A,
			requestUrl: "/ai/v1/messages",
			message: {},
			price: "0.5",
		});
		const billed = await processLogBillingBatch(1000);
		expect(billed.liveLogsProcessed).toBe(2);
		expect(
			new Decimal(billed.creditsDeducted).greaterThanOrEqualTo("0.5"),
		).toBe(true);
		expect(new Decimal(billed.creditsDeducted).lessThan("0.501")).toBe(true);
	});

	test("keeps unknown cost null and charges only authoritative zero or nonzero costs", async () => {
		await persistAIUsage({
			...aiEvent("ai-unknown"),
			cost: null,
			costStatus: "missing",
			meteringOutcome: "unknown_cost",
			finalUsageMissing: true,
		});
		await persistAIUsage({ ...aiEvent("ai-zero"), cost: "0" });
		const result = await processInternalUsageBilling(ORG_A, 1000);
		expect(result.internalUsageLogsProcessed).toBe(2);
		expect((await credits(ORG_A)).toString()).toBe("1000");
		const unknown = await db.query.internalUsageLog.findFirst({
			where: { id: "ai-unknown" },
		});
		expect(unknown?.price).toBeNull();
		expect(unknown?.metadata).toMatchObject({
			meteringOutcome: "unknown_cost",
			finalUsageMissing: true,
		});
	});
});

describe("monthly CPU usage", () => {
	async function usage(organizationId: string) {
		return await db.query.organization.findFirst({
			where: { id: { eq: organizationId } },
			columns: {
				usageCpuMs: true,
				usagePeriodStart: true,
				usageLimitedAt: true,
			},
		});
	}

	beforeEach(async () => {
		vi.stubEnv("WORKER_MONTHLY_CPU_MS_FREE", "150");
		await cleanup();
		await seedOrg(ORG_A, PROJECT_A, DEPLOYMENT_A);
		await seedOrg(ORG_B, PROJECT_B, DEPLOYMENT_B);
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		await cleanup();
	});

	test("adds billed CPU time to the month's usage", async () => {
		await insertRequestLog("usage-1", DEPLOYMENT_A, 40);
		await insertRequestLog("usage-2", DEPLOYMENT_A, 60);

		await processLogBillingBatch(1000);

		const row = await usage(ORG_A);
		expect(row?.usageCpuMs).toBe(100);
		expect(row?.usagePeriodStart?.getUTCDate()).toBe(1);
		expect(row?.usageLimitedAt).toBeNull();
	});

	test("charges a workflow step for its CPU time only", async () => {
		await db.insert(tables.requestLog).values({
			id: "usage-workflow",
			deploymentId: DEPLOYMENT_A,
			method: "POST",
			path: "/_ploy/workflow/execute",
			url: "https://example.test/_ploy/workflow/execute",
			headers: {},
			statusCode: 200,
			cpuTime: 100,
			trigger: "workflow",
		});
		const before = await credits(ORG_A);

		await processLogBillingBatch(1000);

		expect(before.minus(await credits(ORG_A)).toString()).toBe("0.001");
		expect((await usage(ORG_A))?.usageCpuMs).toBe(100);
	});

	test("marks an organization over its allowance", async () => {
		await insertRequestLog("usage-3", DEPLOYMENT_A, 100);
		await processLogBillingBatch(1000);
		await insertRequestLog("usage-4", DEPLOYMENT_A, 100);
		await processLogBillingBatch(1000);

		expect((await usage(ORG_A))?.usageLimitedAt).not.toBeNull();
		expect((await usage(ORG_B))?.usageLimitedAt).toBeNull();
	});

	test("lifts the limit after an upgrade", async () => {
		await insertRequestLog("usage-5", DEPLOYMENT_A, 200);
		await processLogBillingBatch(1000);
		await db
			.update(tables.organization)
			.set({ plan: OrganizationPlan.ENTERPRISE })
			.where(eq(tables.organization.id, ORG_A));

		expect(await refreshUsageLimits()).toBeGreaterThanOrEqual(1);
		expect((await usage(ORG_A))?.usageLimitedAt).toBeNull();
	});

	test("starts a new period when the month has ended", async () => {
		await db
			.update(tables.organization)
			.set({
				usageCpuMs: 500,
				usagePeriodStart: new Date("2020-01-01T00:00:00Z"),
				usageLimitedAt: new Date("2020-01-20T00:00:00Z"),
			})
			.where(eq(tables.organization.id, ORG_A));

		await refreshUsageLimits();

		const row = await usage(ORG_A);
		expect(row?.usageCpuMs).toBe(0);
		expect(row?.usageLimitedAt).toBeNull();
	});
});

function aiEvent(id: string): AIUsageEvent {
	return {
		id,
		createdAt: new Date().toISOString(),
		organizationId: ORG_A,
		projectId: PROJECT_A,
		route: "/v1/chat/completions",
		method: "POST",
		status: 200,
		durationMs: 10,
		outcome: "completed",
		meteringOutcome: "priced",
		finalUsageMissing: false,
		cost: "0.25",
		costStatus: "known",
		model: "arbitrary/model",
		provider: "test",
		inputTokens: 2,
		outputTokens: 4,
	};
}
