import { access, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import { db } from "../../packages/db/src/index.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("start-complete build", () => {
	const ctx = createE2EContext({
		testSuiteName: "start-complete",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 90000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds Ploy Start worker project", async () => {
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
	}, 120000);

	test("deploys and serves root endpoint", async () => {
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
		const data = await response.json();
		expect(data.message).toBe("Welcome to Ploy Start Complete Example");
		expect(data.features).toContain("HTTP routing with Zod validation");
		expect(data.features).toContain("Drizzle ORM integration");
	}, 120000);

	test("serves OpenAPI documentation at /docs", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/docs`);

		expect(response.status).toBe(200);
		const doc = await response.json();
		expect(doc.openapi).toBe("3.1.0");
		expect(doc.info.title).toBe("Ploy Start Complete Example");
		expect(doc.paths).toBeDefined();
	}, 30000);

	test("initializes database via /init endpoint", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/init`);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.success).toBe(true);
		expect(data.message).toBe("Database initialized");
	}, 30000);

	test("creates user via POST /users", async () => {
		// Ensure database is initialized
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/init`);

		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/users`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Test User",
				email: "test@example.com",
			}),
		});

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.success).toBe(true);
		expect(data.user.name).toBe("Test User");
		expect(data.user.email).toBe("test@example.com");
	}, 30000);

	test("lists users via GET /users", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/users`);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.users).toBeDefined();
		expect(Array.isArray(data.users)).toBe(true);
		expect(data.count).toBeGreaterThanOrEqual(0);
	}, 30000);

	test("sends message to queue via /queue/send endpoint", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/queue/send`,
		);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.messageId).toBeDefined();
		expect(typeof data.messageId).toBe("string");

		// Verify message was created in database
		const message = await db.query.queueMessage.findFirst({
			where: { id: data.messageId },
		});
		expect(message).toBeDefined();
		expect(message?.payload).toEqual({
			task: "process",
			timestamp: expect.any(Number),
		});
	}, 30000);

	test("sends batch messages via /queue/batch endpoint", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/queue/batch`,
		);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.messageIds).toBeDefined();
		expect(data.messageIds).toHaveLength(3);

		// Verify all messages were created
		for (let i = 0; i < data.messageIds.length; i++) {
			const message = await db.query.queueMessage.findFirst({
				where: { id: data.messageIds[i] },
			});
			expect(message).toBeDefined();
			expect(message?.payload).toEqual({ task: `batch-${i + 1}` });
		}
	}, 30000);

	test("triggers workflow via /workflow/trigger endpoint", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/workflow/trigger`,
		);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.executionId).toBeDefined();
		expect(typeof data.executionId).toBe("string");
	}, 30000);
});
