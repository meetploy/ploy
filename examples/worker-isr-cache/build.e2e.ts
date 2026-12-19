import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// The builder records `nextjs.cache` in M2; until then the test marks the
// deployment's manifest the way the builder will, so the real handler wires
// the ISR cache bindings for it.
async function markManifestIsr(distDir: string): Promise<void> {
	const path = join(distDir, "ploy-manifest.json");
	const manifest = JSON.parse(await readFile(path, "utf8")) as Record<
		string,
		unknown
	>;
	await writeFile(
		path,
		JSON.stringify({ ...manifest, nextjs: { cache: "isr" } }, null, "\t"),
	);
}

async function waitFor<T>(
	read: () => Promise<T>,
	done: (value: T) => boolean,
	timeoutMs = 15_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let value = await read();
	while (!done(value) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 200));
		value = await read();
	}
	return value;
}

describe("worker-isr-cache build", () => {
	const ctx = createE2EContext({
		testSuiteName: "worker-isr-cache",
		projectDirname: import.meta.dirname,
		startBroker: true,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
		const build = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(build.error).toBeUndefined();
		await markManifestIsr(ctx.distDir);
		const upload = await uploadToS3(
			ctx.distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(upload.success).toBe(true);
	}, 180000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	}, 120000);

	test("defines only the non-enumerable cache facade on env", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/env`);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			keys: ["vars"],
			hasCache: true,
			enumerable: false,
		});
	}, 60000);

	test("answers at once and regenerates through waitUntil and the self-binding", async () => {
		const key = `/page-${String(Date.now())}`;
		const pageUrl = `${ctx.testConfig.deploymentBaseUrl}/page?key=${encodeURIComponent(key)}`;
		// Warm the worker so the timing below measures only the request.
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/env`);

		const started = Date.now();
		const miss = await fetch(pageUrl);
		const elapsed = Date.now() - started;
		expect(await miss.json()).toEqual({ state: "MISS" });
		// The regeneration sleeps 3 s; the response did not wait for it. The
		// margin keeps a slow CI runner from flaking.
		expect(elapsed).toBeLessThan(2000);

		const hit = await waitFor(
			async () =>
				(await (await fetch(pageUrl)).json()) as {
					state: string;
					entry?: { source: string | null; renderedAt: number };
				},
			(body) => body.state === "HIT",
		);
		expect(hit.state).toBe("HIT");
		expect(hit.entry?.source).toBe("background");
		expect(hit.entry?.renderedAt).toBeGreaterThanOrEqual(started);
	}, 60000);

	test("writes and reads tags and takes a lock once", async () => {
		const tags = (await (
			await fetch(`${ctx.testConfig.deploymentBaseUrl}/tags?tag=models`)
		).json()) as { revalidated: boolean; tags: Record<string, unknown> };
		expect(tags.revalidated).toBe(true);
		expect(tags.tags.models).toMatchObject({
			revalidatedAt: expect.any(Number),
		});

		const lock = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/lock?url=${encodeURIComponent(`/lock-${String(Date.now())}`)}`,
		);
		expect(await lock.json()).toEqual({ first: true, second: false });
	}, 60000);
});
