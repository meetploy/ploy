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

describe("vite-ssr build", () => {
	const ctx = createE2EContext({
		testSuiteName: "vite-ssr",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds vite-ssr project", async () => {
		try {
			await rm(ctx.distDir, { recursive: true, force: true });
		} catch {
			// Ignore if doesn't exist
		}

		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});

		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);
		expect(result.outputDir).toBe(ctx.distDir);

		await expect(access(result.outputDir)).resolves.toBeUndefined();

		const indexPath = join(result.outputDir, "index.js");
		await expect(access(indexPath)).resolves.toBeUndefined();

		const content = await readFile(indexPath, "utf-8");
		expect(content).toContain("fetch");
		expect(content).toContain("Vite SSR");
	}, 300000);

	test("runs vite-ssr via handler", async () => {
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
		expect(uploadResult.uploadedFiles).toBeGreaterThan(0);

		const response = await fetch(ctx.testConfig.deploymentBaseUrl);

		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain("Vite SSR");
		expect(text).toContain("Server-side rendered React with Vite");
	}, 300000);
});
