import { access, readFile, rm } from "fs/promises";
import { join } from "path";

import { afterAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/worker/src/services/build.js";
import { uploadToS3 } from "../../apps/worker/src/services/upload.js";
import { db, tables } from "../../packages/db/src/index.js";

// Test constants
const TEST_PROJECT_ID = "e2e-simple-worker-project";
const TEST_DEPLOYMENT_ID = "e2e-simple-worker-deployment";
const TEST_DEPLOYMENT_URL = "e2e-simple-worker";

describe("simple-worker build", () => {
	const projectDir = join(import.meta.dirname, ".");
	const distDir = join(projectDir, "dist");

	afterAll(async () => {
		// Clean up build artifacts
		try {
			await rm(distDir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors
		}

		// Clean up database entries
		try {
			// await db
			// 	.delete(tables.deployment)
			// 	.where(eq(tables.deployment.id, TEST_DEPLOYMENT_ID));
			// await db
			// 	.delete(tables.project)
			// 	.where(eq(tables.project.id, TEST_PROJECT_ID));
		} catch {
			// Ignore cleanup errors
		}
	});

	test("builds simple worker project", async () => {
		// Clean up any previous build artifacts
		try {
			await rm(distDir, { recursive: true, force: true });
		} catch {
			// Ignore if doesn't exist
		}

		// Build the simple worker project
		const result = await buildFromDirectory({
			projectDir,
			projectKind: "dynamic",
		});

		// Build should succeed
		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);

		// Build should output to correct directory
		expect(result.outputDir).toBe(distDir);

		// Output directory should exist
		await expect(access(result.outputDir)).resolves.toBeUndefined();

		// Should produce index.js as main worker file
		const indexPath = join(result.outputDir, "index.js");
		await expect(access(indexPath)).resolves.toBeUndefined();

		// Worker output should contain fetch handler
		const content = await readFile(indexPath, "utf-8");
		expect(content).toContain("fetch");
		expect(content).toContain("hi!");
	}, 120000);

	test("runs worker via handler", async () => {
		// Build the worker first
		const result = await buildFromDirectory({
			projectDir,
			projectKind: "dynamic",
		});
		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);

		// Upload to S3
		const uploadResult = await uploadToS3(
			distDir,
			TEST_PROJECT_ID,
			TEST_DEPLOYMENT_ID,
			"dynamic",
		);
		console.log("Upload result:", uploadResult);
		expect(uploadResult.success).toBe(true);
		expect(uploadResult.uploadedFiles).toBeGreaterThan(0);

		// Insert project record
		await db
			.insert(tables.project)
			.values({
				id: TEST_PROJECT_ID,
				name: "E2E Simple Worker",
				organizationId: "test-org-id",
				kind: "dynamic",
				deploymentUrl: TEST_DEPLOYMENT_URL,
				latestDeploymentId: TEST_DEPLOYMENT_ID,
			})
			.onConflictDoUpdate({
				target: tables.project.id,
				set: {
					latestDeploymentId: TEST_DEPLOYMENT_ID,
				},
			});

		// Insert deployment record
		await db
			.insert(tables.deployment)
			.values({
				id: TEST_DEPLOYMENT_ID,
				projectId: TEST_PROJECT_ID,
				status: "success",
				branch: "main",
				sanitizedBranch: "main",
				commitSha: "e2e0000000000000000000000000000000000000",
				url: `${TEST_DEPLOYMENT_URL}--e2e0000.ploy.localtest.me`,
			})
			.onConflictDoUpdate({
				target: tables.deployment.id,
				set: {
					status: "success",
				},
			});

		// Make HTTP request to handler
		const url = `http://${TEST_DEPLOYMENT_URL}.ploy.localtest.me`;
		console.log("url:", url);
		const response = await fetch(url);

		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toBe("hi!");
	}, 120000);
});
