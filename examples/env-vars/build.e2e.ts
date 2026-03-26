import { access, readFile, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	db,
	EnvironmentVariableKind,
	tables,
} from "../../packages/db/src/index.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("env-vars build", () => {
	const ctx = createE2EContext({
		testSuiteName: "env-vars",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);

		// Insert environment variables into the database for production resolution
		await db
			.insert(tables.environmentVariable)
			.values([
				{
					projectId: ctx.testConfig.projectId,
					key: "APP_NAME",
					value: "my-app",
					kind: EnvironmentVariableKind.PLAINTEXT,
				},
				{
					projectId: ctx.testConfig.projectId,
					key: "SECRET_KEY",
					value: "prod-secret-key-456",
					kind: EnvironmentVariableKind.SECRET,
				},
				{
					projectId: ctx.testConfig.projectId,
					key: "API_URL",
					value: "https://api.production.com",
					kind: EnvironmentVariableKind.PLAINTEXT,
				},
			])
			.onConflictDoNothing();
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds env-vars worker project", async () => {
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
	}, 120000);

	test("runs worker via handler with env vars", async () => {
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

		// Test root endpoint - should show hardcoded APP_NAME
		const rootResponse = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(rootResponse.status).toBe(200);
		const rootText = await rootResponse.text();
		expect(rootText).toContain("APP_NAME: my-app");

		// Test /vars endpoint - should show all env vars from database
		const varsResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/vars`,
		);
		expect(varsResponse.status).toBe(200);
		const varsData = (await varsResponse.json()) as {
			APP_NAME: string;
			SECRET_KEY: string;
			API_URL: string;
		};
		expect(varsData.APP_NAME).toBe("my-app");
		expect(varsData.SECRET_KEY).toBe("prod-secret-key-456");
		expect(varsData.API_URL).toBe("https://api.production.com");
	}, 120000);
});
