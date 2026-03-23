import { access, readFile, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("vite-cloudflare-static build", () => {
	const ctx = createE2EContext({
		testSuiteName: "vite-cloudflare-static",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds a Cloudflare Vite project with worker assets", async () => {
		try {
			await rm(ctx.distDir, { recursive: true, force: true });
		} catch {
			// Ignore if it doesn't exist.
		}

		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});

		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);
		expect(result.outputDir).toBe(ctx.distDir);
		expect(result.assetsDir).toBe(join(ctx.distDir, "client"));
		expect(result.assetConfig).toEqual({
			notFoundHandling: "single-page-application",
			runWorkerFirst: ["/api/*"],
		});

		await expect(
			access(join(ctx.distDir, "ploy-manifest.json")),
		).resolves.toBeUndefined();
		await expect(
			access(join(ctx.distDir, "client", "index.html")),
		).resolves.toBeUndefined();
		await expect(
			access(join(ctx.distDir, "client", "docs", "index.html")),
		).resolves.toBeUndefined();

		const manifest = JSON.parse(
			await readFile(join(ctx.distDir, "ploy-manifest.json"), "utf-8"),
		) as { mainModule: string };
		await expect(
			access(join(ctx.distDir, manifest.mainModule)),
		).resolves.toBeUndefined();
	}, 120000);

	test("serves HTML, static assets, SPA fallback, and worker APIs", async () => {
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
			{
				assetsDir: result.assetsDir,
			},
		);

		expect(uploadResult.success).toBe(true);
		expect(uploadResult.uploadedFiles).toBeGreaterThan(0);

		const homeResponse = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(homeResponse.status).toBe(200);
		expect(await homeResponse.text()).toContain("Vite Cloudflare Worker App");

		const apiResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/hello`,
		);
		expect(apiResponse.status).toBe(200);
		expect(await apiResponse.json()).toEqual({
			message: "hello from worker",
			pathname: "/api/hello",
		});

		const docsResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/docs/`,
		);
		expect(docsResponse.status).toBe(200);
		expect(await docsResponse.text()).toContain("Static docs page");

		const spaResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/settings/profile`,
			{
				headers: {
					Accept: "text/html",
				},
			},
		);
		expect(spaResponse.status).toBe(200);
		expect(await spaResponse.text()).toContain("Vite Cloudflare Worker App");

		const nonNavigationMissResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/missing-route`,
		);
		expect(nonNavigationMissResponse.status).toBe(404);
		expect(await nonNavigationMissResponse.json()).toEqual({
			error: "Not Found",
			pathname: "/missing-route",
		});

		const missingApiResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/missing`,
		);
		expect(missingApiResponse.status).toBe(404);
		expect(await missingApiResponse.json()).toEqual({
			error: "Not Found",
			pathname: "/api/missing",
		});
	}, 120000);
});
