import { rm } from "fs/promises";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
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

		const uploadResult = await uploadToS3(
			ctx.distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(uploadResult.success).toBe(true);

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
	}, 600000);
});
