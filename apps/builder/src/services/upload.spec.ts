import { mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";

import { uploadToS3 } from "./upload.js";

// Mock addLogEntry to prevent publishing to Redis during unit tests
vi.mock("@/utils/add-log-entry.js", () => ({
	addLogEntry: vi.fn(),
}));

describe("upload service", () => {
	let testDir: string;
	let testRepositoryId: string;
	let testDeploymentId: string;

	beforeEach(async () => {
		// Create a temporary directory for test files
		testDir = join(tmpdir(), `upload-test-${String(Date.now())}`);
		testRepositoryId = `test-repo-${String(Date.now())}`;
		testDeploymentId = `test-deployment-${String(Date.now())}`;
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		// Clean up test directory
		await rm(testDir, { recursive: true, force: true });
	});

	describe("uploadToS3", () => {
		test("should successfully upload test file to S3/R2", async () => {
			// Skip test if S3 credentials are not configured
			if (
				!process.env.S3_ACCESS_KEY_ID ||
				!process.env.S3_SECRET_ACCESS_KEY ||
				!process.env.S3_BUCKET
			) {
				console.log("Skipping S3 upload test - credentials not configured");
				return;
			}

			// Create test files
			const indexHtml = `<!DOCTYPE html>
<html>
<head><title>Test Page</title></head>
<body><h1>Test Upload</h1></body>
</html>`;

			const stylesCss = `body { margin: 0; padding: 20px; }`;

			await writeFile(join(testDir, "index.html"), indexHtml);
			await writeFile(join(testDir, "styles.css"), stylesCss);

			// Create a subdirectory with a file
			const assetsDir = join(testDir, "assets");
			await mkdir(assetsDir);
			await writeFile(join(assetsDir, "test.txt"), "Test content");

			// Upload to S3 as static build
			const result = await uploadToS3(
				testDir,
				testRepositoryId,
				testDeploymentId,
				"static",
			);

			// Verify upload result
			expect(result.success).toBe(true);
			expect(result.uploadedFiles).toBe(3);
			expect(result.baseUrl).toBeTruthy();
			expect(result.baseUrl).toContain(testRepositoryId);
			expect(result.baseUrl).toContain(testDeploymentId);
			expect(result.error).toBeUndefined();
		});

		test("should handle missing S3 bucket configuration", async () => {
			// Temporarily unset S3_BUCKET and set NODE_ENV to production to force S3 upload
			const originalBucket = process.env.S3_BUCKET;
			const originalNodeEnv = process.env.NODE_ENV;
			delete process.env.S3_BUCKET;
			process.env.NODE_ENV = "production";

			const result = await uploadToS3(
				testDir,
				testRepositoryId,
				testDeploymentId,
			);

			// Restore original values
			if (originalBucket) {
				process.env.S3_BUCKET = originalBucket;
			}
			if (originalNodeEnv) {
				process.env.NODE_ENV = originalNodeEnv;
			} else {
				delete process.env.NODE_ENV;
			}

			expect(result.success).toBe(false);
			expect(result.uploadedFiles).toBe(0);
			expect(result.error).toContain("S3_BUCKET");
		});

		test("should handle non-existent directory", async () => {
			const nonExistentDir = join(tmpdir(), "non-existent-dir");

			const result = await uploadToS3(
				nonExistentDir,
				testRepositoryId,
				testDeploymentId,
			);

			expect(result.success).toBe(false);
			expect(result.uploadedFiles).toBe(0);
			expect(result.error).toBeTruthy();
		});

		test("should handle empty directory", async () => {
			// Skip test if S3 credentials are not configured
			if (
				!process.env.S3_ACCESS_KEY_ID ||
				!process.env.S3_SECRET_ACCESS_KEY ||
				!process.env.S3_BUCKET
			) {
				console.log("Skipping S3 upload test - credentials not configured");
				return;
			}

			// testDir is already empty
			const result = await uploadToS3(
				testDir,
				testRepositoryId,
				testDeploymentId,
			);

			expect(result.success).toBe(true);
			expect(result.uploadedFiles).toBe(0);
			expect(result.baseUrl).toBeTruthy();
		});
	});
});
