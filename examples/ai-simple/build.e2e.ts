import { access, readFile, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import { OrganizationPlan } from "../../packages/db/src/index.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
	updateOrganizationPlan,
} from "../../vitest/setup/e2e-utils.js";

describe("simple-ai build", () => {
	const ctx = createE2EContext({
		testSuiteName: "simple-ai",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds simple worker project", async () => {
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
		expect(content).toContain("# ai-simple");
		expect(content).toContain("Write a haiku about local dev");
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
		expect(response.headers.get("content-type")).toContain("text/markdown");
		expect(text).toContain("# ai-simple");
		expect(text).toContain("/ai?prompt=Write+a+haiku+about+local+dev");
	}, 120000);

	test("routes AI requests through proxy", async () => {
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

	test("returns 403 for Free plan organizations", async () => {
		// Temporarily downgrade organization to Free plan
		await updateOrganizationPlan(
			ctx.testConfig.organizationId,
			OrganizationPlan.FREE,
		);

		try {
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
			const response = await fetch(url);
			const data = (await response.json()) as Record<string, unknown>;

			console.log("AI response for Free plan:", {
				status: response.status,
				data,
			});

			expect(response.status).toBe(403);
			expect(data).toHaveProperty("error", "Pro plan required");
			expect(data).toHaveProperty(
				"message",
				"AI service requires a Pro plan. Please upgrade to use this feature.",
			);
			expect(data).not.toHaveProperty("upgrade_url");
		} finally {
			// Restore Pro plan for other tests
			await updateOrganizationPlan(
				ctx.testConfig.organizationId,
				OrganizationPlan.PRO,
			);
		}
	}, 120000);
});
