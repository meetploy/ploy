import { access, readFile, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import { db, eq, tables } from "../../packages/db/src/index.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("db-simple build", () => {
	const ctx = createE2EContext({
		testSuiteName: "db-simple",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);

		// Enable D1 for this project
		await db
			.update(tables.project)
			.set({ usesD1: true })
			.where(eq(tables.project.id, ctx.testConfig.projectId));
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds db worker project", async () => {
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
		// Check for database-related code (D1Database interface or DB usage)
		expect(
			content.includes("D1Database") ||
				content.includes("DB.prepare") ||
				content.includes("DB.exec"),
		).toBe(true);
	}, 120000);

	test("runs db worker via handler", async () => {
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

		// Test basic response
		const response = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain("DB Test Worker");
	}, 120000);

	test("initializes database", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/init`);
		expect(response.status).toBe(200);

		const data = await response.json();
		expect(data.success).toBe(true);
		expect(data.message).toBe("Database initialized");
	}, 30000);

	test("inserts data into database", async () => {
		// Insert a user
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/insert`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "John Doe",
				email: "john@example.com",
			}),
		});

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.success).toBe(true);
		expect(data.meta.rows_written).toBe(1);
	}, 30000);

	test("queries database with all()", async () => {
		// Get all users
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/users`);
		expect(response.status).toBe(200);

		const data = await response.json();
		expect(data.success).toBe(true);
		expect(data.count).toBeGreaterThan(0);
		expect(data.users).toBeInstanceOf(Array);
		expect(data.users[0]).toHaveProperty("name");
		expect(data.users[0]).toHaveProperty("email");
	}, 30000);

	test("queries database with first()", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/first`);
		expect(response.status).toBe(200);

		const data = await response.json();
		expect(data.user).toBeTruthy();
		expect(data.user).toHaveProperty("name");
		expect(data.user).toHaveProperty("email");
	}, 30000);

	test("queries database with first(colName)", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/user/john@example.com`,
		);
		expect(response.status).toBe(200);

		const data = await response.json();
		expect(data.name).toBe("John Doe");
	}, 30000);

	test("queries database with raw()", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/raw`);
		expect(response.status).toBe(200);

		const data = await response.json();
		expect(data.raw).toBeInstanceOf(Array);
		expect(data.raw.length).toBeGreaterThan(0);
		expect(data.raw[0]).toBeInstanceOf(Array); // Each row is an array
	}, 30000);

	test.skip("performs batch operations on database", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/batch`, {
			method: "POST",
		});
		expect(response.status).toBe(200);

		const data = await response.json();
		expect(data.success).toBe(true);
		expect(data.results).toHaveLength(2);
		expect(data.results[0].success).toBe(true);
		expect(data.results[1].success).toBe(true);
		expect(data.results[0].meta.rows_written).toBe(1);
		expect(data.results[1].meta.rows_written).toBe(1);
	}, 30000);

	test("persists data across requests", async () => {
		// Get all users - should include the one we inserted (John)
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/users`);
		expect(response.status).toBe(200);

		const data = await response.json();
		expect(data.count).toBeGreaterThanOrEqual(1); // At least John
		expect(data.users).toBeInstanceOf(Array);
		expect(data.users[0]).toHaveProperty("name", "John Doe");
		expect(data.users[0]).toHaveProperty("email", "john@example.com");
	}, 30000);
});
