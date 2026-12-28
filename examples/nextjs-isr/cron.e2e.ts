import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	expectCached,
	getPage,
	isrEnvironment,
	setModels,
	triggerCron,
	waitForPage,
	type Page,
} from "./e2e/helpers.js";
import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	cleanupTestDatabase,
	createE2EContext,
	setupE2EServices,
	setupTestDatabase,
	teardownE2EServices,
	type TestDatabaseConfig,
} from "../../vitest/setup/e2e-utils.js";

// revalidateTag from a cron handler (@meetploy/nextjs): worker/index.ts
// revalidates the `prices` tag when the model list in the MODELS cache
// changes, and the next GET of /prices renders fresh.
describe("nextjs-isr cron revalidation", () => {
	const run = Date.now().toString(36);
	const ctx = createE2EContext({
		testSuiteName: "nextjs-isr-cron",
		projectDirname: import.meta.dirname,
		startBroker: true,
	});
	// Entries are keyed by deployment, so a fresh id per run starts cold.
	ctx.testConfig.deploymentId = `e2e-nextjs-isr-cron-${run}`;
	ctx.testConfig.environmentVariables = Object.entries(isrEnvironment).map(
		([key, value]) => ({ key, value }),
	);
	// Project B: same app, same tag, its own organization and MODELS cache.
	const other: TestDatabaseConfig = {
		organizationId: "e2e-nextjs-isr-cron-other-org",
		projectId: "e2e-nextjs-isr-cron-other-project",
		deploymentId: `e2e-nextjs-isr-cron-other-${run}`,
		deploymentUrl: "e2e-nextjs-isr-cron-other",
		deploymentBaseUrl:
			"http://e2e-nextjs-isr-cron-other.ploy.localtest.me:8080",
		projectName: "E2E Nextjs ISR Cron Other",
		projectKind: "dynamic",
		cacheBindings: [{ bindingName: "MODELS", cacheName: "models" }],
		environmentVariables: ctx.testConfig.environmentVariables,
	};
	const base = () => ctx.testConfig.deploymentBaseUrl;

	beforeAll(async () => {
		await setupE2EServices(ctx);
		const build = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
			environmentVariables: isrEnvironment,
		});
		expect(build.error).toBeUndefined();
		expect(build.success).toBe(true);
		expect(build.hasHandlers).toBe(true);
		for (const [projectId, deploymentId] of [
			[ctx.testConfig.projectId, ctx.testConfig.deploymentId],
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
		await setupTestDatabase(other);
	}, 600_000);

	afterAll(async () => {
		await cleanupTestDatabase(other);
		await teardownE2EServices(ctx);
	}, 120_000);

	/** A cached /prices: one render, then hits with that render's nonce. */
	async function cachedPrices(baseUrl: string): Promise<Page> {
		const first = await getPage(`${baseUrl}/prices`);
		expect(first.status).toBe(200);
		const hit = await waitForPage(
			`${baseUrl}/prices`,
			(page) => page.ploy === "hit",
		);
		expectCached(hit);
		return hit;
	}

	test("a cron tick revalidates /prices when the model list changes", async () => {
		await setModels(base(), `model-a ${run}`);
		// The first tick records the list's hash (and revalidates once).
		await triggerCron(base());
		const before = await cachedPrices(base());

		// An unchanged list: the tick revalidates nothing.
		await triggerCron(base());
		const unchanged = await getPage(`${base()}/prices`);
		expectCached(unchanged);
		expect(unchanged.nonce).toBe(before.nonce);

		// A changed list: the next GET after the tick renders fresh.
		await setModels(base(), `model-a model-b ${run}`);
		expectCached(await getPage(`${base()}/prices`));
		await triggerCron(base());
		const fresh = await getPage(`${base()}/prices`);
		expect(fresh.status).toBe(200);
		expect(fresh.ploy).toBe("miss");
		expect(fresh.nonce).toBeDefined();
		expect(fresh.nonce).not.toBe(before.nonce);
		const settled = await waitForPage(
			`${base()}/prices`,
			(page) => page.ploy === "hit",
		);
		expectCached(settled);
		expect(settled.nonce).toBe(fresh.nonce);
	}, 120_000);

	test("ISOLATION: a cron in project B revalidating `prices` leaves project A's /prices cached", async () => {
		await setModels(base(), `model-a ${run} isolation`);
		await triggerCron(base());
		const a = await cachedPrices(base());

		await setModels(other.deploymentBaseUrl, `model-b ${run}`);
		await triggerCron(other.deploymentBaseUrl);
		const b = await cachedPrices(other.deploymentBaseUrl);

		// B's list changes and B's cron revalidates its own `prices` tag.
		await setModels(other.deploymentBaseUrl, `model-b model-c ${run}`);
		await triggerCron(other.deploymentBaseUrl);
		const bFresh = await getPage(`${other.deploymentBaseUrl}/prices`);
		expect(bFresh.status).toBe(200);
		expect(bFresh.ploy).toBe("miss");
		expect(bFresh.nonce).not.toBe(b.nonce);

		// A's /prices is still the same cached render.
		const aAfter = await getPage(`${base()}/prices`);
		expectCached(aAfter);
		expect(aAfter.nonce).toBe(a.nonce);
		// And A's own cron, with A's list unchanged, does not touch it either.
		await triggerCron(base());
		const aStill = await getPage(`${base()}/prices`);
		expectCached(aStill);
		expect(aStill.nonce).toBe(a.nonce);
	}, 120_000);
});
