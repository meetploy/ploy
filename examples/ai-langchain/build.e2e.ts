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

describe("ai-langchain build", () => {
	const ctx = createE2EContext({
		testSuiteName: "ai-langchain",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds LangChain worker project", async () => {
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
		expect(content).toContain("LangChain");
	}, 120000);

	test("runs worker via handler", async () => {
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
		expect(text).toBe("LangChain agent example!");
	}, 120000);

	test("routes AI requests through LangChain", async () => {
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

		const url = `${ctx.testConfig.deploymentBaseUrl}/ai`;
		let response: Response | null = null;
		let data: Record<string, unknown> | null = null;
		let lastError: Error | null = null;

		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				response = await fetch(url);
				data = await response.json();
				if (response.status === 200) {
					break;
				}
				console.log(`AI request attempt ${attempt + 1} failed:`, {
					status: response.status,
					data,
				});
			} catch (error) {
				lastError = error instanceof Error ? error : new Error(String(error));
				console.log(
					`AI request attempt ${attempt + 1} error:`,
					lastError.message,
				);
			}
			await new Promise((resolve) => {
				setTimeout(resolve, 1000);
			});
		}

		if (!response || !data) {
			throw lastError || new Error("AI request failed after retries");
		}

		console.log("AI response:", { status: response.status, data });

		expect(response.status).toBe(200);
		expect(data).toHaveProperty("choices");
		expect((data as { choices?: unknown[] }).choices).toBeInstanceOf(Array);
		expect((data as { choices: unknown[] }).choices.length).toBeGreaterThan(0);
	}, 120000);
});
