import { readFile, rm } from "fs/promises";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { createHash } from "node:crypto";
import { join } from "node:path";
import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import { ASSET_INDEX_OBJECT_NAME } from "../../packages/shared/src/asset-index.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// Regression: Next.js 16 apps with a `proxy.ts` failed to build with the
// builder's default OpenNext adapter ("Node.js middleware is not currently
// supported"), and Next.js 16.4 apps built with it crashed on every request
// ("Unexpected loadManifest(/.next/server/preview-props.json) call!"). This
// example pins the builder's default adapter versions (asserted in
// build-nextjs.spec.ts).
describe("nextjs-proxy build", () => {
	const ctx = createE2EContext({
		testSuiteName: "nextjs-proxy",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds and serves a Next.js 16 app with Node.js middleware", async () => {
		await rm(ctx.distDir, { recursive: true, force: true });

		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);
		expect(result.assetConfig).toMatchObject({ binding: "ASSETS" });

		const uploadResult = await uploadToS3(
			ctx.distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(uploadResult.success).toBe(true);
		expect(
			JSON.parse(
				await readFile(join(ctx.distDir, "ploy-manifest.json"), "utf8"),
			),
		).toMatchObject({
			assets: { binding: "ASSETS", index: ASSET_INDEX_OBJECT_NAME },
		});

		const asset = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/static-probe.json`,
		);
		expect(asset.status).toBe(200);
		expect(await asset.json()).toEqual({ static: "asset" });

		const page = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(page.status).toBe(200);
		expect(await page.text()).toContain("Next.js Proxy Example");
		// sha256("/") computed by node:crypto inside proxy.ts
		expect(page.headers.get("x-proxy-hash")).toBe("8a5edab282632443");

		const rewritten = await fetch(`${ctx.testConfig.deploymentBaseUrl}/old`);
		expect(rewritten.status).toBe(200);
		expect(await rewritten.text()).toContain("Next.js Proxy Example");
		// sha256("/old"): the proxy saw the original path before rewriting
		expect(rewritten.headers.get("x-proxy-hash")).toBe("6d69407ea481e45e");

		for (const path of [
			"/opengraph-image",
			"/eager/opengraph-image",
			"/docs-og/image.png",
			"/docs-og/quick-start/image.png",
		]) {
			const image = await fetch(`${ctx.testConfig.deploymentBaseUrl}${path}`);
			expect(image.status).toBe(200);
			expect(image.headers.get("content-type")).toBe("image/png");
			expect(Buffer.from(await image.arrayBuffer())).toEqual(
				await readFile(
					join(ctx.projectDir, ".next/server/app", `${path}.body`),
				),
			);
			if (!path.startsWith("/eager/")) {
				expect(image.headers.get("x-proxy-hash")).toBe(
					createHash("sha256").update(path).digest("hex").slice(0, 16),
				);
			}
		}

		for (const path of ["/request-data", "/isr"]) {
			const first = await fetch(`${ctx.testConfig.deploymentBaseUrl}${path}`);
			const second = await fetch(`${ctx.testConfig.deploymentBaseUrl}${path}`);
			expect(first.status).toBe(200);
			expect(second.status).toBe(200);
			expect(await first.text()).not.toBe(await second.text());
		}
	}, 600000);
});
