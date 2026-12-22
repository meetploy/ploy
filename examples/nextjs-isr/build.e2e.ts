import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	ISR_WINDOW_SECONDS,
	expectCached,
	getPage,
	isrEnvironment,
	revalidatePrices,
	sleep,
	waitForPage,
} from "./e2e/helpers.js";
import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// nextjs.cache: isr end to end: the builder's generated config and overrides,
// the real handler's facade and the broker's Redis cache.
describe("nextjs-isr build", () => {
	const ctx = createE2EContext({
		testSuiteName: "nextjs-isr",
		projectDirname: import.meta.dirname,
		startBroker: true,
	});
	// Entries are keyed by deployment, so a fresh id per run starts cold.
	ctx.testConfig.deploymentId = `e2e-nextjs-isr-${Date.now().toString(36)}`;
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
		expect(build.success).toBe(true);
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

	test("generates the isr config, the overrides and the manifest flag", async () => {
		const config = await readFile(
			join(ctx.projectDir, "open-next.config.ts"),
			"utf8",
		);
		expect(config).toContain(
			'import { createPloyIsrOverrides } from "./.ploy/nextjs-isr-overrides.mjs";',
		);
		expect(
			await readFile(
				join(ctx.projectDir, ".ploy/nextjs-isr-overrides.mjs"),
				"utf8",
			),
		).toContain("export function createPloyIsrOverrides");
		expect(
			JSON.parse(
				await readFile(join(ctx.distDir, "ploy-manifest.json"), "utf8"),
			),
		).toMatchObject({
			nextjs: { cache: "isr" },
			assets: { binding: "ASSETS" },
		});
		const seeds = await readdir(
			join(ctx.projectDir, ".open-next/assets/cdn-cgi/_next_cache"),
			{ recursive: true },
		);
		expect(seeds.some((path) => path.endsWith("time.cache"))).toBe(true);
		expect(seeds.some((path) => path.endsWith("static.cache"))).toBe(true);
	});

	test("serves the static control page from the build", async () => {
		const first = await getPage(`${base()}/static`);
		const second = await getPage(`${base()}/static`);
		expectCached(first);
		expectCached(second);
		expect(first.nonce).toBeDefined();
		expect(second.nonce).toBe(first.nonce);
	}, 60_000);

	test("goes MISS, HIT, STALE, then fresh within the time window", async () => {
		const url = `${base()}/time/zone-${Date.now().toString(36)}`;
		const miss = await getPage(url);
		expect(miss.status).toBe(200);
		expect(miss.ploy).toBe("miss");
		expect(miss.next).toBe("MISS");
		expect(miss.age).toBeNull();
		expect(miss.nonce).toBeDefined();

		// The write finishes in waitUntil after the response.
		const hit = await waitForPage(url, (page) => page.ploy === "hit", 10_000);
		expectCached(hit);
		expect(hit.nonce).toBe(miss.nonce);
		expect(hit.age).toBeLessThan(ISR_WINDOW_SECONDS);

		await sleep((ISR_WINDOW_SECONDS + 1) * 1000);
		const stale = await getPage(url);
		expectCached(stale, "stale");
		expect(stale.nonce).toBe(miss.nonce);
		expect(stale.age).toBeGreaterThanOrEqual(ISR_WINDOW_SECONDS);

		const fresh = await waitForPage(
			url,
			(page) => page.nonce !== miss.nonce,
			20_000,
		);
		expect(fresh.status).toBe(200);
		expect(fresh.nonce).not.toBe(miss.nonce);
		expect(["hit", "stale"]).toContain(fresh.ploy);
		expect(fresh.age).toBeLessThan(ISR_WINDOW_SECONDS * 2);
	}, 90_000);

	test("regenerates a build-time page once its window has passed", async () => {
		const seeded = await getPage(`${base()}/time`);
		expect(seeded.status).toBe(200);
		expect(["hit", "stale"]).toContain(seeded.ploy);
		expect(seeded.age).not.toBeNull();
		const fresh = await waitForPage(
			`${base()}/time`,
			(page) => page.nonce !== seeded.nonce && page.ploy === "hit",
			30_000,
		);
		expect(fresh.nonce).not.toBe(seeded.nonce);
		expectCached(fresh);
	}, 60_000);

	test("answers RSC and HEAD from the same entry as the HTML", async () => {
		const url = `${base()}/time/rsc-${Date.now().toString(36)}`;
		await getPage(url);
		const html = await waitForPage(url, (page) => page.ploy === "hit", 10_000);
		expectCached(html);
		const rsc = await getPage(url, { headers: { RSC: "1" } });
		expectCached(rsc);
		expect(rsc.contentType).toContain("text/x-component");
		expect(rsc.body).toContain(html.nonce);
		const head = await fetch(url, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("x-ploy-cache")).toBe("hit");
		expect(head.headers.get("age")).toMatch(/^\d+$/);
		expect(await head.text()).toBe("");
	}, 60_000);

	test("revalidateTag makes the next GET fresh", async () => {
		const url = `${base()}/prices`;
		const before = await waitForPage(url, (page) => page.ploy === "hit");
		expectCached(before);
		expect((await getPage(url)).nonce).toBe(before.nonce);

		const refused = await revalidatePrices(base(), "wrong-secret");
		expect(refused.status).toBe(401);
		expect((await getPage(url)).nonce).toBe(before.nonce);

		const revalidated = await revalidatePrices(base());
		expect(revalidated.status).toBe(200);
		expect(await revalidated.json()).toEqual({ revalidated: true });
		const after = await getPage(url);
		expect(after.status).toBe(200);
		expect(after.nonce).not.toBe(before.nonce);
		const cached = await waitForPage(url, (page) => page.ploy === "hit");
		expect(cached.nonce).toBe(after.nonce);
	}, 60_000);

	test("Pages Router res.revalidate regenerates the page", async () => {
		const url = `${base()}/pages-isr`;
		const before = await getPage(url);
		expect(before.status).toBe(200);
		expect(["hit", "stale"]).toContain(before.ploy);
		expect((await getPage(url)).nonce).toBe(before.nonce);

		const refused = await fetch(`${base()}/api/revalidate-pages`, {
			method: "POST",
		});
		expect(refused.status).toBe(401);
		const revalidated = await fetch(`${base()}/api/revalidate-pages`, {
			method: "POST",
			headers: { "x-revalidate-secret": isrEnvironment.REVALIDATE_SECRET },
		});
		expect(await revalidated.json()).toEqual({ revalidated: true });
		const after = await waitForPage(
			url,
			(page) => page.nonce !== before.nonce,
			10_000,
		);
		expect(after.status).toBe(200);
		expect(after.nonce).not.toBe(before.nonce);
	}, 60_000);

	test("bypasses the cache for draft mode and unsafe methods", async () => {
		const url = `${base()}/time`;
		const draft = await getPage(url, {
			headers: { cookie: "__prerender_bypass=e2e" },
		});
		expect(draft.status).toBe(200);
		expect(draft.ploy).toBe("bypass");
		expect(draft.age).toBeNull();
		const posted = await fetch(`${base()}/api/revalidate`, { method: "POST" });
		expect(posted.headers.get("x-ploy-cache")).toBe("bypass");
		await posted.body?.cancel();
	}, 60_000);
});
