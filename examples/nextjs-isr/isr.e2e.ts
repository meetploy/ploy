import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	expectCached,
	getPage,
	ISR_WINDOW_SECONDS,
	isrEnvironment,
	revalidatePrices,
	revalidatePricesWithAction,
	sleep,
	startRedisProxy,
	waitForPage,
} from "./e2e/helpers.js";
import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import { db, eq, tables } from "../../packages/db/src/index.js";
import {
	cleanupTestDatabase,
	createE2EContext,
	setupE2EServices,
	setupTestDatabase,
	teardownE2EServices,
	type TestDatabaseConfig,
} from "../../vitest/setup/e2e-utils.js";

// Isolation and failure modes of nextjs.cache: isr: entries are per
// deployment, tags per project, and a Redis outage degrades to rendering.
describe("nextjs-isr isolation", () => {
	const run = Date.now().toString(36);
	const ctx = createE2EContext({
		testSuiteName: "nextjs-isr-isolation",
		projectDirname: import.meta.dirname,
		startBroker: true,
	});
	ctx.testConfig.deploymentId = `e2e-nextjs-isr-isolation-${run}`;
	ctx.testConfig.environmentVariables = Object.entries(isrEnvironment).map(
		([key, value]) => ({ key, value }),
	);
	const previousDeploymentId = `${ctx.testConfig.deploymentId}-previous`;
	const other: TestDatabaseConfig = {
		organizationId: "e2e-nextjs-isr-other-org",
		projectId: "e2e-nextjs-isr-other-project",
		deploymentId: `e2e-nextjs-isr-other-${run}`,
		deploymentUrl: "e2e-nextjs-isr-other",
		deploymentBaseUrl: "http://e2e-nextjs-isr-other.ploy.localtest.me:8080",
		projectName: "E2E Nextjs ISR Other",
		projectKind: "dynamic",
		environmentVariables: ctx.testConfig.environmentVariables,
	};
	const base = () => ctx.testConfig.deploymentBaseUrl;
	let redis: Awaited<ReturnType<typeof startRedisProxy>>;

	beforeAll(async () => {
		// The broker reaches Redis only through this proxy, so the last test
		// can take Redis away without touching the Redis other suites use.
		redis = await startRedisProxy(Number(process.env.REDIS_PORT) || 6380);
		ctx.brokerEnv = { REDIS_PORT: String(redis.port) };
		await setupE2EServices(ctx);
		const build = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
			environmentVariables: isrEnvironment,
		});
		expect(build.error).toBeUndefined();
		for (const [projectId, deploymentId] of [
			[ctx.testConfig.projectId, ctx.testConfig.deploymentId],
			[ctx.testConfig.projectId, previousDeploymentId],
			[other.projectId, other.deploymentId],
		]) {
			const upload = await uploadToS3(
				ctx.distDir,
				projectId,
				deploymentId,
				"dynamic",
			);
			expect(upload.success).toBe(true);
		}
		// An older deployment of the same project, reachable by pinning it.
		await db
			.insert(tables.deployment)
			.values({
				id: previousDeploymentId,
				projectId: ctx.testConfig.projectId,
				commitSha: `${previousDeploymentId}-sha`,
				branch: "main",
				sanitizedBranch: "main",
				url: `${ctx.testConfig.deploymentUrl}--previous.ploy.localtest.me`,
				status: "success",
				skewProtection: true,
				createdAt: new Date(Date.now() - 60 * 60 * 1000),
			})
			.onConflictDoNothing();
		await setupTestDatabase(other);
	}, 600_000);

	afterAll(async () => {
		await redis?.stop();
		await db
			.delete(tables.deployment)
			.where(eq(tables.deployment.id, previousDeploymentId));
		await cleanupTestDatabase(other);
		await teardownE2EServices(ctx);
	}, 120_000);

	async function warm(url: string, init: RequestInit = {}) {
		const miss = await getPage(url, init);
		expect(miss.ploy).toBe("miss");
		const hit = await waitForPage(
			url,
			(page) => page.ploy === "hit",
			10_000,
			init,
		);
		expectCached(hit);
		expect(hit.nonce).toBe(miss.nonce);
		return hit;
	}

	test("a deployment never reads another deployment's entries", async () => {
		const path = `/time/deploy-${run}`;
		const pinned = { headers: { "x-deployment-id": previousDeploymentId } };
		const response = await fetch(`${base()}${path}`, pinned);
		expect(response.headers.get("x-ploy-deployment-id")).toBe(
			previousDeploymentId,
		);
		await response.body?.cancel();
		const previous = await waitForPage(
			`${base()}${path}`,
			(page) => page.ploy === "hit",
			10_000,
			pinned,
		);
		expectCached(previous);

		const latest = await getPage(`${base()}${path}`);
		expect(latest.status).toBe(200);
		expect(latest.ploy).toBe("miss");
		expect(latest.nonce).not.toBe(previous.nonce);
		// And the previous deployment still has its own entry.
		expect((await getPage(`${base()}${path}`, pinned)).nonce).toBe(
			previous.nonce,
		);
	}, 60_000);

	test("ISOLATION: a second project with the same paths and tags never sees or purges the first's entries", async () => {
		const path = `/time/project-${run}`;
		const first = await warm(`${base()}${path}`);
		const second = await getPage(`${other.deploymentBaseUrl}${path}`);
		expect(second.status).toBe(200);
		expect(second.ploy).toBe("miss");
		expect(second.nonce).not.toBe(first.nonce);
		const secondHit = await waitForPage(
			`${other.deploymentBaseUrl}${path}`,
			(page) => page.ploy === "hit",
		);
		expect(secondHit.nonce).toBe(second.nonce);
		expect((await getPage(`${base()}${path}`)).nonce).toBe(first.nonce);

		// Same tag in both projects: each revalidateTag purges only its own.
		const prices = await waitForPage(
			`${base()}/prices`,
			(page) => page.ploy === "hit",
		);
		const otherPrices = await waitForPage(
			`${other.deploymentBaseUrl}/prices`,
			(page) => page.ploy === "hit",
		);
		expect((await revalidatePrices(other.deploymentBaseUrl)).status).toBe(200);
		const otherFresh = await getPage(`${other.deploymentBaseUrl}/prices`);
		expect(otherFresh.nonce).not.toBe(otherPrices.nonce);
		const unchanged = await getPage(`${base()}/prices`);
		expectCached(unchanged);
		expect(unchanged.nonce).toBe(prices.nonce);

		expect((await revalidatePrices(base())).status).toBe(200);
		expect((await getPage(`${base()}/prices`)).nonce).not.toBe(prices.nonce);
		const otherSettled = await waitForPage(
			`${other.deploymentBaseUrl}/prices`,
			(page) => page.ploy === "hit",
		);
		expect(otherSettled.nonce).toBe(otherFresh.nonce);
	}, 90_000);

	test("labels every cache state with x-ploy-cache, and age only on cached answers", async () => {
		const url = `${base()}/time/states-${run}`;
		const miss = await getPage(url);
		expect(miss.status).toBe(200);
		expect(miss.ploy).toBe("miss");
		expect(miss.next).toBe("MISS");
		expect(miss.age).toBeNull();

		const hit = await waitForPage(url, (page) => page.ploy === "hit", 10_000);
		expectCached(hit);
		expect([hit.opennext, hit.next]).toContain("HIT");
		expect(hit.age).toBeLessThan(ISR_WINDOW_SECONDS);

		await sleep((ISR_WINDOW_SECONDS + 1) * 1000);
		const stale = await getPage(url);
		expectCached(stale, "stale");
		expect([stale.opennext, stale.next]).toContain("STALE");
		expect(stale.nonce).toBe(miss.nonce);
		expect(stale.age).toBeGreaterThanOrEqual(ISR_WINDOW_SECONDS);

		const draft = await getPage(url, {
			headers: { cookie: "__prerender_bypass=e2e" },
		});
		expect(draft.status).toBe(200);
		expect(draft.ploy).toBe("bypass");
		expect(draft.age).toBeNull();

		const posted = await fetch(`${base()}/api/revalidate`, { method: "POST" });
		expect(posted.status).toBe(401);
		expect(posted.headers.get("x-ploy-cache")).toBe("bypass");
		expect(posted.headers.get("age")).toBeNull();
		await posted.body?.cancel();
	}, 60_000);

	test("a server action's revalidateTag makes /prices fresh", async () => {
		const prices = await waitForPage(
			`${base()}/prices`,
			(page) => page.ploy === "hit",
		);
		expectCached(prices);
		const action = await revalidatePricesWithAction(base());
		expect(action.status).toBeLessThan(400);
		await action.body?.cancel();
		const fresh = await getPage(`${base()}/prices`);
		expect(fresh.status).toBe(200);
		expect(fresh.ploy).not.toBe("hit");
		expect(fresh.nonce).not.toBe(prices.nonce);
	}, 60_000);

	test("with Redis stopped, pages render 200 and revalidations answer 503", async () => {
		const path = `/time/outage-${run}`;
		await warm(`${base()}${path}`);
		await redis.stop();
		for (const url of [
			`${base()}${path}`,
			`${base()}/time/unseen-${run}`,
			`${base()}/prices`,
			`${base()}/static`,
		]) {
			const page = await getPage(url);
			expect(page.status, url).toBe(200);
			expect(page.ploy, url).toBe("bypass");
			expect(page.nonce, url).toBeDefined();
		}

		// A revalidation that cannot be applied is never reported as done:
		// Next.js runs it after the route handler returned and OpenNext
		// swallows the PloyIsrRevalidateError, so the platform answers a
		// retryable 503 instead of the app's 200.
		const revalidated = await revalidatePrices(base());
		expect(revalidated.status).toBe(503);
		expect(revalidated.headers.get("retry-after")).toBe("1");
		expect(revalidated.headers.get("x-ploy-cache")).toBe("bypass");
		expect(await revalidated.text()).toContain("Cache revalidation failed");

		const action = await revalidatePricesWithAction(base());
		expect(action.status).toBe(503);
		expect(action.headers.get("x-ploy-cache")).toBe("bypass");
		await action.body?.cancel();
	}, 60_000);
});
