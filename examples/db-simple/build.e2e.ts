import { access, readFile, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import {
	PLOY_DB_MIGRATIONS_TABLE,
	runProjectDbMigrations,
} from "../../apps/builder/src/services/db-migrations.js";
import {
	execDatabaseQuery,
	prepareDatabaseQuery,
} from "../../apps/builder/src/services/db-service.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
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
	let buildResult: Awaited<ReturnType<typeof buildFromDirectory>>;
	let migrationResult: Awaited<ReturnType<typeof runProjectDbMigrations>>;

	function getDatabaseId(): string {
		const dbBinding = ctx.testConfig.dbBindings?.find(
			(binding) => binding.bindingName === "DB",
		);

		if (!dbBinding) {
			throw new Error("Expected a DB binding in the db-simple example");
		}

		return `${ctx.testConfig.organizationId}-${dbBinding.databaseName}`;
	}

	beforeAll(async () => {
		await setupE2EServices(ctx);
		try {
			await rm(ctx.distDir, { recursive: true, force: true });
		} catch {
			// Ignore if doesn't exist
		}

		await execDatabaseQuery({
			databaseId: getDatabaseId(),
			organizationId: ctx.testConfig.organizationId,
			query: `
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS ${PLOY_DB_MIGRATIONS_TABLE};
`,
		});

		buildResult = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(buildResult.error).toBeUndefined();
		expect(buildResult.success).toBe(true);

		migrationResult = await runProjectDbMigrations({
			deploymentId: ctx.testConfig.deploymentId,
			migrationsDir: join(ctx.projectDir, "migrations"),
			organizationId: ctx.testConfig.organizationId,
			databaseBindings: [
				{
					bindingName: "DB",
					databaseId: getDatabaseId(),
				},
			],
		});

		const uploadResult = await uploadToS3(
			ctx.distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(uploadResult.success).toBe(true);
		expect(uploadResult.uploadedFiles).toBeGreaterThan(0);
	}, 120000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds db worker project", async () => {
		expect(buildResult.outputDir).toBe(ctx.distDir);
		await expect(access(buildResult.outputDir)).resolves.toBeUndefined();

		const indexPath = join(buildResult.outputDir, "index.js");
		await expect(access(indexPath)).resolves.toBeUndefined();
		const content = await readFile(indexPath, "utf-8");
		expect(content).toContain("fetch");
		expect(
			content.includes("Database") ||
				content.includes("DB.prepare") ||
				content.includes("DB.exec"),
		).toBe(true);
	}, 120000);

	test("runs db worker via handler", async () => {
		const response = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain("DB Test Worker");
	}, 120000);

	test("applies nested db migrations before requests", async () => {
		expect(migrationResult).toEqual({
			appliedCount: 1,
			skippedCount: 0,
			targetCount: 1,
		});

		const migrationRows = await prepareDatabaseQuery<{ filename: string }>({
			databaseId: getDatabaseId(),
			organizationId: ctx.testConfig.organizationId,
			query: `SELECT filename FROM ${PLOY_DB_MIGRATIONS_TABLE} ORDER BY filename ASC`,
		});
		expect(migrationRows.results).toContainEqual({
			filename: "20260403171410_init/migration.sql",
		});

		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/users`);
		expect(response.status).toBe(200);

		const data = await response.json();
		expect(data.success).toBe(true);
		expect(data.count).toBe(0);
	}, 30000);

	test("inserts data into database", async () => {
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

	test("performs batch operations on database", async () => {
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
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/users`);
		expect(response.status).toBe(200);

		const data = await response.json();
		expect(data.count).toBeGreaterThanOrEqual(1); // At least John
		expect(data.users).toBeInstanceOf(Array);
		expect(
			data.users.some(
				(user: { name: string; email: string }) =>
					user.name === "John Doe" && user.email === "john@example.com",
			),
		).toBe(true);
	}, 30000);
});
