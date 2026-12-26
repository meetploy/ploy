import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { processBillingJob } from "@/jobs/billing.js";

import {
	AI_USAGE_STREAM,
	aiUsageRedisClient,
	ANONYMOUS_AI_USAGE_STREAM,
	consumeAIUsage,
	initAIUsageStream,
} from "@meetploy/cache";
import {
	closeDatabase,
	db,
	OrganizationPlan,
	RequestLogs,
	sql,
	tables,
} from "@meetploy/db";
import { exactColumns } from "@meetploy/db/testing/exact-columns";
import { withRequestLogContext } from "@meetploy/logger";
import { createAIToken, fullHour } from "@meetploy/shared";
import { proxyAIRequest } from "@meetploy/tools";

import { processAIUsageQueue } from "./ai-usage-queue-processor.js";

// Billing works on everything it finds.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const STREAMS = [AI_USAGE_STREAM, ANONYMOUS_AI_USAGE_STREAM];
/** Everything in these tests that belongs to a caller of the app. */
/** What an app sends on that passes the headers of its visitor through. */
const BROWSER_HEADERS = {
	"accept-language": "de-AT",
	origin: "https://visited.example",
	referer: "https://visited.example/page",
	"sec-ch-ua-platform": "visitor-os",
	"true-client-ip": "203.0.113.7",
	"x-session-id": "visitor-session",
};
const CALLER =
	/anna|visit|203\.0\.113|de-AT|338384dc|4bf92f35|grant|deployment-of|project-of/i;

interface Target {
	organizationId: string;
	projectId: string;
	deploymentId: string;
}

let off: Target;
let full: Target;
let token: Record<string, string>;
const upstream = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>();

async function seed(name: string, requestLogs: RequestLogs): Promise<Target> {
	const target = {
		organizationId: `ai-org-${name}`,
		projectId: `project-of-${name}`,
		deploymentId: `deployment-of-${name}`,
	};
	await db.insert(tables.organization).values({
		id: target.organizationId,
		name,
		plan: OrganizationPlan.PRO,
		credits: "1000",
		updatedAt: new Date("2026-03-01T10:00:00Z"),
	});
	await db.insert(tables.project).values({
		id: target.projectId,
		name,
		organizationId: target.organizationId,
		deploymentUrl: target.projectId,
		ai: true,
		requestLogs,
	});
	await db.insert(tables.deployment).values({
		id: target.deploymentId,
		projectId: target.projectId,
		commitSha: "abc123",
		url: target.projectId,
	});
	return target;
}

async function call(
	path: string,
	bearer: string,
	body: object,
): Promise<Response> {
	return await proxyAIRequest(
		new Request(`http://internal/ai${path}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${bearer}`,
				"x-request-id": "338384dc-f3ce-4356-af5d-d967191aab5c",
				traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
				"x-llmgateway-user": "anna",
				"x-title": "Page of Anna",
				...BROWSER_HEADERS,
				"x-no-fallback": "true",
			},
			body: JSON.stringify(body),
		}),
	);
}

/** A request of the app, whose answer is read to its end. */
async function ask(target: Target, bearer = token[target.projectId]) {
	const response = await call("/v1/chat/completions", bearer, {
		model: "vendor/model",
		messages: [],
	});
	expect(response.status).toBe(200);
	await response.text();
}

async function delegate(target: Target, input: object = {}) {
	const response = await call("/delegate", token[target.projectId], {
		tenantId: "tenant-anna",
		taskId: "task-anna",
		models: ["vendor/model"],
		ttlSeconds: 600,
		...input,
	});
	expect(response.status).toBe(200);
	return (await response.json()) as {
		token: string;
		grantId: string;
		expiresAt: number;
	};
}

async function grant(id: string) {
	const row = await db.query.aiDelegation.findFirst({ where: { id } });
	return row!;
}

const revoke = async (target: Target, grantId: string) =>
	await call("/delegate/revoke", token[target.projectId], { grantId });

const usage = async ({ projectId }: Target) =>
	await db.query.internalUsageLog.findMany({ where: { projectId } });
const lines = async ({ deploymentId }: Target) =>
	await db.query.liveLog.findMany({ where: { deploymentId } });
const account = async ({ organizationId }: Target) =>
	await db.query.organization.findFirst({
		where: { id: organizationId },
		columns: { credits: true, updatedAt: true },
	});

/** The entries of a stream and every id Redis still knows of it. */
async function known(stream: string): Promise<string> {
	return JSON.stringify([
		await aiUsageRedisClient.xinfo("STREAM", stream),
		await aiUsageRedisClient.xrange(stream, "-", "+"),
	]);
}

/** Times of today in milliseconds or as text, finer than the hour. */
const exactTimes = (text: string) =>
	[
		...(text.match(/\d{13}/g) ?? []).map(Number),
		...(text.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g) ?? []).map(Date.parse),
	].filter(
		(time) =>
			Math.abs(time - Date.now()) < 86_400_000 && time % 3_600_000 !== 0,
	);

const sentHeaders = () =>
	JSON.stringify([
		...new Headers(upstream.mock.lastCall?.[1].headers).entries(),
	]);

beforeAll(async () => {
	vi.stubEnv("LLM_GATEWAY_API_KEY", "upstream-key");
	vi.stubEnv("PLOY_AI_TOKEN_SECRET", "a-test-secret-of-at-least-32-characters");
	vi.stubGlobal("fetch", upstream);
	off = await seed("off", RequestLogs.OFF);
	full = await seed("full", RequestLogs.FULL);
	token = {};
	for (const { projectId, deploymentId } of [off, full]) {
		token[projectId] = await createAIToken(projectId, deploymentId);
	}
});

beforeEach(async () => {
	upstream.mockReset();
	upstream.mockImplementation(async () =>
		Response.json({
			model: "vendor/model",
			usage: { prompt_tokens: 3, completion_tokens: 4, cost: 0.25 },
		}),
	);
	await aiUsageRedisClient.del(...STREAMS);
	await initAIUsageStream();
	await db.delete(tables.liveLog);
	await db.delete(tables.internalUsageLog);
	await db.delete(tables.aiDelegation);
	await db.update(tables.organization).set({
		credits: "1000",
		updatedAt: new Date("2026-03-01T10:00:00Z"),
	});
});

afterAll(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	await aiUsageRedisClient.del(...STREAMS);
	await closeDatabase();
	await database.drop();
});

describe("an AI request of a project with request logs off", () => {
	test("is stored without its time or anything about the caller", async () => {
		const { token: delegated } = await delegate(off);
		await ask(off);
		await ask(off, delegated);

		const queued = await known(ANONYMOUS_AI_USAGE_STREAM);
		expect(exactTimes(queued)).toEqual([]);
		expect(queued).not.toMatch(/anna|338384dc|4bf92f35|grantId/i);
		expect(await aiUsageRedisClient.xlen(AI_USAGE_STREAM)).toBe(0);

		await processAIUsageQueue();
		await processBillingJob();
		expect(await aiUsageRedisClient.xlen(ANONYMOUS_AI_USAGE_STREAM)).toBe(0);
		const [rows, logs] = [await usage(off), await lines(off)];
		expect(rows).toHaveLength(2);
		expect(logs).toHaveLength(2);
		for (const row of [...rows, ...logs]) {
			expect(exactColumns(row)).toEqual([]);
			expect(row.billedAt).not.toBeNull();
			expect(JSON.stringify(row)).not.toMatch(
				/anna|338384dc|4bf92f35|grantId/i,
			);
		}
		const ids = rows.map((row) => row.id);
		expect(JSON.stringify(logs)).not.toMatch(new RegExp(ids.join("|")));
		expect(logs[0]).toMatchObject({
			requestUrl: "",
			kind: "ai",
			metadata: { model: "vendor/model", inputTokens: 3, outputTokens: 4 },
		});
	});

	test("does not name the request or its project to the gateway", async () => {
		const { token: delegated } = await delegate(off);
		for (const bearer of [token[off.projectId], delegated]) {
			await ask(off, bearer);
			expect(sentHeaders()).not.toMatch(CALLER);
			expect(sentHeaders()).toContain(off.organizationId);
			expect(sentHeaders()).toContain("x-no-fallback");
		}
	});

	test("costs the same, and the account does not tell when", async () => {
		const before = (await account(off))?.updatedAt;
		for (const target of [off, full]) {
			await ask(target);
			await ask(target);
		}
		await processAIUsageQueue();
		await processBillingJob();
		await processBillingJob();
		const [ofOff, ofFull] = [await account(off), await account(full)];
		expect(Number(ofFull?.credits)).toBeLessThan(999.5);
		expect(ofOff?.credits).toBe(ofFull?.credits);
		expect(ofOff?.updatedAt).toEqual(before);
		expect(ofFull?.updatedAt).not.toEqual(before);
	});

	test("is stored once if a worker stops before it says so", async () => {
		await ask(off);
		await consumeAIUsage();
		await aiUsageRedisClient.xclaim(
			ANONYMOUS_AI_USAGE_STREAM,
			"ai_usage_processors",
			"stopped",
			0,
			"0-1",
			"IDLE",
			3_600_000,
		);
		const acknowledge = vi
			.spyOn(aiUsageRedisClient, "multi")
			.mockImplementationOnce(() => {
				throw new Error("connection lost");
			});
		await processAIUsageQueue();
		acknowledge.mockRestore();
		expect(await usage(off)).toHaveLength(1);
		await aiUsageRedisClient.xclaim(
			ANONYMOUS_AI_USAGE_STREAM,
			"ai_usage_processors",
			"stopped",
			0,
			"0-1",
			"IDLE",
			3_600_000,
		);
		await vi.waitFor(
			async () => {
				await processAIUsageQueue();
				expect(await aiUsageRedisClient.xlen(ANONYMOUS_AI_USAGE_STREAM)).toBe(
					0,
				);
			},
			{ timeout: 10_000, interval: 100 },
		);
		expect(await usage(off)).toHaveLength(1);
		expect(await lines(off)).toHaveLength(1);
	});

	test("is stored the same way if Redis refuses it", async () => {
		vi.spyOn(aiUsageRedisClient, "xadd").mockRejectedValueOnce(
			new Error("unavailable"),
		);
		await ask(off);
		const [row] = await usage(off);
		expect(exactColumns(row)).toEqual([]);
	});

	test("counts as one while the handler cannot read the setting", async () => {
		await withRequestLogContext({ requestLogs: "off" }, async () => {
			await ask(full);
		});
		await processAIUsageQueue();
		const [row] = await usage(full);
		expect(exactColumns(row)).toEqual([]);
		expect(sentHeaders()).not.toMatch(CALLER);
	});
});

describe("a delegated token of a project with request logs off", () => {
	test("never has its exact times or its tenant stored", async () => {
		const issued = await delegate(off, {
			rate: { requests: 2, windowSeconds: 60 },
		});
		await ask(off, issued.token);
		const row = await grant(issued.grantId);
		expect(row).toMatchObject({ tenantId: "", taskId: "", requestCount: 1 });
		// How long before its expiry the window started, not when.
		expect(row.rateWindowStart!.getTime() / 1000).toBeCloseTo(-600, -1);
		expect(exactColumns({ ...row, rateWindowStart: null })).toEqual([]);
		expect(row.expiresAt.getTime()).toBeGreaterThan(issued.expiresAt);

		const revoked = await revoke(off, issued.grantId);
		expect(await revoked.json()).toEqual({ revoked: true, requestCount: 1 });
		const { revokedAt } = await grant(issued.grantId);
		expect(revokedAt).toEqual(fullHour(Date.now()));
	});

	test("keeps its limits", async () => {
		const limited = await delegate(off, { maxRequests: 1 });
		await ask(off, limited.token);
		const rated = await delegate(off, {
			rate: { requests: 1, windowSeconds: 60 },
		});
		await ask(off, rated.token);
		const revoked = await delegate(off);
		await revoke(off, revoked.grantId);
		for (const [bearer, status] of [
			[limited.token, 429],
			[rated.token, 429],
			[revoked.token, 403],
		] as const) {
			const response = await call("/v1/chat/completions", bearer, {
				model: "vendor/model",
			});
			expect(response.status).toBe(status);
		}
		await db.execute(sql`
			update ai_delegation
			set rate_window_start = rate_window_start - interval '61 seconds'
			where id = ${rated.grantId}`);
		await ask(off, rated.token);
	});

	test("ends with its token, not with the hour in its row", async () => {
		const { token: short } = await delegate(off, { ttlSeconds: 1 });
		// Its body arrives after the token has expired.
		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				await new Promise((resolve) => setTimeout(resolve, 1_200));
				controller.enqueue(
					new TextEncoder().encode(JSON.stringify({ model: "vendor/model" })),
				);
				controller.close();
			},
		});
		const init: RequestInit & { duplex: "half" } = {
			method: "POST",
			headers: { authorization: `Bearer ${short}` },
			body,
			duplex: "half",
		};
		const response = await proxyAIRequest(
			new Request("http://internal/ai/v1/chat/completions", init),
		);
		expect(response.status).toBe(429);
		expect(upstream).not.toHaveBeenCalled();
	});

	test("still works if it was issued before the change", async () => {
		const issued = await delegate(full);
		await db.update(tables.project).set({ requestLogs: RequestLogs.OFF });
		try {
			await ask(full, issued.token);
			await revoke(full, issued.grantId);
			const { revokedAt } = await grant(issued.grantId);
			expect(revokedAt).toEqual(fullHour(Date.now()));
		} finally {
			await db.execute(sql`
				update project set request_logs = 'full'
				where id = ${full.projectId}`);
		}
	});
});

describe("an AI request of a project with request logs full", () => {
	test("is stored and named as before", async () => {
		const issued = await delegate(full, {
			rate: { requests: 9, windowSeconds: 60 },
		});
		await ask(full, issued.token);
		await ask(full);
		for (const name of ["project", "deployment", "request-id"]) {
			expect(sentHeaders()).toContain(`x-llmgateway-ploy-${name}`);
		}
		expect(sentHeaders()).toContain("anna");
		expect(sentHeaders()).toContain("visitor-session");
		await processAIUsageQueue();
		await processBillingJob();

		const rows = await usage(full);
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(exactColumns(row)).toEqual([
				"billedAt",
				"createdAt",
				"processedAt",
			]);
			expect(row.metadata).toMatchObject({ requestId: row.id });
		}
		expect((await lines(full)).map((row) => row.id).sort()).toEqual(
			rows.map((row) => row.id).sort(),
		);
		expect(JSON.stringify(rows)).toContain("tenant-anna");

		await revoke(full, issued.grantId);
		const row = await grant(issued.grantId);
		expect(row).toMatchObject({
			tenantId: "tenant-anna",
			taskId: "task-anna",
			expiresAt: new Date(issued.expiresAt),
		});
		for (const time of [row.createdAt, row.revokedAt, row.rateWindowStart]) {
			expect(Math.abs(time!.getTime() - Date.now())).toBeLessThan(60_000);
		}
	});
});
