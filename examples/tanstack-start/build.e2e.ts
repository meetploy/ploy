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

describe("tanstack-start-prerender build", () => {
	const ctx = createE2EContext({
		testSuiteName: "tanstack-start-prerender",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds a TanStack Start Cloudflare app with prerendered routes", async () => {
		try {
			await rm(ctx.distDir, { recursive: true, force: true });
		} catch {
			// Ignore if it does not exist.
		}

		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});

		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);
		expect(result.outputDir).toBe(ctx.distDir);
		expect(result.assetsDir).toBe(join(ctx.distDir, "client"));

		await expect(
			access(join(ctx.distDir, "ploy-manifest.json")),
		).resolves.toBeUndefined();
		await expect(
			access(join(ctx.distDir, "client", "index.html")),
		).resolves.toBeUndefined();
		await expect(
			access(join(ctx.distDir, "client", "about", "index.html")),
		).resolves.toBeUndefined();

		const homeHtml = await readFile(
			join(ctx.distDir, "client", "index.html"),
			"utf-8",
		);
		expect(homeHtml).toContain("Overview page rendered at build time");

		const aboutHtml = await readFile(
			join(ctx.distDir, "client", "about", "index.html"),
			"utf-8",
		);
		expect(aboutHtml).toContain("About page rendered at build time");
	}, 180000);

	test("serves prerendered pages and worker routes after upload", async () => {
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
		expect(await homeResponse.text()).toContain(
			"Prerendered TanStack Start on Cloudflare",
		);

		const aboutResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/about`,
		);
		expect(aboutResponse.status).toBe(200);
		expect(await aboutResponse.text()).toContain(
			"About page rendered at build time",
		);

		const apiResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/hello`,
		);
		expect(apiResponse.status).toBe(200);
		expect(await apiResponse.json()).toEqual({
			capabilities: ["prerendered routes", "worker routes"],
			message: "hello from worker",
			pathname: "/api/hello",
		});
	}, 180000);
});
