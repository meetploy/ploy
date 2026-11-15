import { rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import {
	PLOY_DB_MIGRATIONS_TABLE,
	runProjectDbMigrations,
} from "../../apps/builder/src/services/db-migrations.js";
import { execDatabaseQuery } from "../../apps/builder/src/services/db-service.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("db-vector build", () => {
	const ctx = createE2EContext({
		testSuiteName: "db-vector",
		projectDirname: import.meta.dirname,
	});
	let buildResult: Awaited<ReturnType<typeof buildFromDirectory>>;
	let migrationResult: Awaited<ReturnType<typeof runProjectDbMigrations>>;

	function getDatabaseId(): string {
		const dbBinding = ctx.testConfig.dbBindings?.find(
			(binding) => binding.bindingName === "DB",
		);

		if (!dbBinding) {
			throw new Error("Expected a DB binding in the db-vector example");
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
DROP TABLE IF EXISTS chunks;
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

	async function post<T>(path: string, body: unknown): Promise<T> {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(response.status).toBe(200);
		return (await response.json()) as T;
	}

	test("applies a migration that creates and fills a vector table", async () => {
		expect(migrationResult).toEqual({
			appliedCount: 1,
			skippedCount: 0,
			targetCount: 1,
		});

		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/chunks/1`,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id: 1,
			agent_id: "seed",
			content: "seeded by a migration",
			embedding: "[0.6,0.8,0]",
		});
	}, 30000);

	test("inserts Float32Array and JSON array embeddings via the handler", async () => {
		const data = await post<{ inserted: number }>("/chunks", [
			{ agentId: "a", content: "refund policy", embedding: [1, 0, 0] },
			{
				agentId: "a",
				content: "returns window",
				embedding: [0.9, 0.1, 0],
				encoding: "json",
			},
			{ agentId: "a", content: "shipping", embedding: [0, 1, 0] },
			{ agentId: "b", content: "other agent", embedding: [1, 0, 0] },
		]);
		expect(data.inserted).toBe(4);
	}, 30000);

	test("searches one partition above the threshold", async () => {
		const data = await post<{
			matches: Array<{ content: string; similarity: number }>;
		}>("/search", { agentId: "a", embedding: [1, 0, 0], threshold: 0.3 });

		expect(data.matches.map((match) => match.content)).toEqual([
			"refund policy",
			"returns window",
		]);
		expect(data.matches[1].similarity).toBeCloseTo(0.99388, 4);
	}, 30000);

	test("deletes a partition", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/agents/a`,
			{ method: "DELETE" },
		);
		expect(await response.json()).toEqual({ deleted: 3 });
	}, 30000);
});
