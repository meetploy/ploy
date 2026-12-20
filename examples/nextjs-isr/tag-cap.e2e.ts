import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	expectCached,
	getPage,
	isrEnvironment,
	revalidatePrices,
	waitForPage,
} from "./e2e/helpers.js";
import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// A tag write the broker cannot store (here: the project's tag cap, lowered
// to one tag) marks the whole project stale instead, so revalidateTag still
// takes effect and the route answers 200.
describe("nextjs-isr tag cap", () => {
	const run = Date.now().toString(36);
	const ctx = createE2EContext({
		testSuiteName: "nextjs-isr-tag-cap",
		projectDirname: import.meta.dirname,
		startBroker: true,
		brokerEnv: { NEXTJS_CACHE_MAX_TAGS: "1" },
	});
	// A fresh project per run, so earlier runs' tag records do not count.
	ctx.testConfig.projectId = `e2e-nextjs-isr-tag-cap-project-${run}`;
	ctx.testConfig.deploymentId = `e2e-nextjs-isr-tag-cap-${run}`;
	ctx.testConfig.environmentVariables = Object.entries(isrEnvironment).map(
		([key, value]) => ({ key, value }),
	);
	const base = () => ctx.testConfig.deploymentBaseUrl;

	beforeAll(async () => {
		await setupE2EServices(ctx);
		const build = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
			environmentVariables: isrEnvironment,
		});
		expect(build.error).toBeUndefined();
		const upload = await uploadToS3(
			ctx.distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(upload.success).toBe(true);
	}, 600_000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	}, 120_000);

	test("revalidateTag past the tag cap still makes /prices stale on the next GET", async () => {
		const prices = await waitForPage(
			`${base()}/prices`,
			(page) => page.ploy === "hit",
		);
		expectCached(prices);

		// The one tag record the project may hold.
		const filler = await revalidatePrices(base(), undefined, `filler-${run}`);
		expect(filler.status).toBe(200);
		expect(await filler.json()).toEqual({ revalidated: true });
		expect((await getPage(`${base()}/prices`)).nonce).toBe(prices.nonce);

		// `prices` is a second tag: not stored, so the project is marked stale.
		const revalidated = await revalidatePrices(base());
		expect(revalidated.status).toBe(200);
		expect(await revalidated.json()).toEqual({ revalidated: true });

		const fresh = await getPage(`${base()}/prices`);
		expect(fresh.status).toBe(200);
		expect(fresh.ploy).not.toBe("hit");
		expect(fresh.nonce).not.toBe(prices.nonce);
		const settled = await waitForPage(
			`${base()}/prices`,
			(page) => page.ploy === "hit",
		);
		expect(settled.nonce).toBe(fresh.nonce);
	}, 90_000);
});
