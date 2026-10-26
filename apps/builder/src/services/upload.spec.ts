import { mkdir, rm, writeFile } from "fs/promises";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "os";
import { join } from "path";

import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";

import {
	decodeModulePack,
	MAX_DYNAMIC_WORKER_CODE_BYTES,
	MODULE_PACK_OBJECT_NAME,
} from "@meetploy/shared";

import { uploadToS3 } from "./upload.js";

const s3Mocks = vi.hoisted(() => ({
	send: vi.fn(),
}));

vi.mock("@aws-sdk/client-s3", () => ({
	S3Client: class {
		public send = s3Mocks.send;
	},
	PutObjectCommand: class {
		public constructor(public readonly input: Record<string, unknown>) {}
	},
}));

// Mock addLogEntry to prevent publishing to Redis during unit tests
vi.mock("@/utils/add-log-entry.js", () => ({
	addLogEntry: vi.fn(),
}));

describe("upload service", () => {
	let testDir: string;
	let testRepositoryId: string;
	let testDeploymentId: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		s3Mocks.send.mockResolvedValue({});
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
		test("uploads an opaque module pack for dynamic builds", async () => {
			const originalS3Env = {
				bucket: process.env.S3_BUCKET,
				accessKeyId: process.env.S3_ACCESS_KEY_ID,
				secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
			};
			process.env.S3_BUCKET = "ploy";
			process.env.S3_ACCESS_KEY_ID = "access-key";
			process.env.S3_SECRET_ACCESS_KEY = "secret-key";

			try {
				await writeFile(join(testDir, "worker.js"), "export default {};");
				await writeFile(join(testDir, "chunk.js"), "export const chunk = 1;");
				await writeFile(
					join(testDir, "module.wasm"),
					new Uint8Array([0, 97, 115, 109]),
				);
				await mkdir(join(testDir, "assets"));
				await writeFile(
					join(testDir, "assets", "client.js"),
					"export const client = true;",
				);

				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
				);

				expect(result.success).toBe(true);
				expect(result.uploadedFiles).toBe(6);

				const commands = s3Mocks.send.mock.calls.map(
					([command]) =>
						command as {
							input: {
								Key: string;
								Body: Uint8Array;
								ContentEncoding?: string;
							};
						},
				);
				const modulePackCommand = commands.find((command) =>
					command.input.Key.endsWith(`/${MODULE_PACK_OBJECT_NAME}`),
				);
				expect(modulePackCommand).toBeDefined();
				expect(modulePackCommand?.input.ContentEncoding).toBeUndefined();

				const modulePack = decodeModulePack(
					new Uint8Array(gunzipSync(modulePackCommand!.input.Body)),
				);
				expect(modulePack.entrypoint).toBe("worker.js");
				expect(modulePack.modules.map((module) => module.path)).toEqual([
					"chunk.js",
					"module.wasm",
					"worker.js",
				]);

				const manifestCommand = commands.find((command) =>
					command.input.Key.endsWith("/ploy-manifest.json"),
				);
				expect(manifestCommand?.input.ContentEncoding).toBe("gzip");
				expect(
					JSON.parse(gunzipSync(manifestCommand!.input.Body).toString("utf-8")),
				).toEqual({
					version: 1,
					modulePack: MODULE_PACK_OBJECT_NAME,
				});
			} finally {
				if (originalS3Env.bucket === undefined) {
					delete process.env.S3_BUCKET;
				} else {
					process.env.S3_BUCKET = originalS3Env.bucket;
				}
				if (originalS3Env.accessKeyId === undefined) {
					delete process.env.S3_ACCESS_KEY_ID;
				} else {
					process.env.S3_ACCESS_KEY_ID = originalS3Env.accessKeyId;
				}
				if (originalS3Env.secretAccessKey === undefined) {
					delete process.env.S3_SECRET_ACCESS_KEY;
				} else {
					process.env.S3_SECRET_ACCESS_KEY = originalS3Env.secretAccessKey;
				}
			}
		});

		test("fails a dynamic build whose worker code exceeds the runtime limit", async () => {
			const originalS3Env = {
				bucket: process.env.S3_BUCKET,
				accessKeyId: process.env.S3_ACCESS_KEY_ID,
				secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
			};
			process.env.S3_BUCKET = "ploy";
			process.env.S3_ACCESS_KEY_ID = "access-key";
			process.env.S3_SECRET_ACCESS_KEY = "secret-key";

			try {
				await writeFile(join(testDir, "worker.js"), "export default {};");
				await writeFile(
					join(testDir, "chunk.js"),
					new Uint8Array(MAX_DYNAMIC_WORKER_CODE_BYTES),
				);

				const result = await uploadToS3(
					testDir,
					testRepositoryId,
					testDeploymentId,
					"dynamic",
				);

				expect(result.success).toBe(false);
				expect(result.error).toContain("Worker bundle is too large");
				expect(result.error).toContain("chunk.js (64.0 MiB)");
				expect(s3Mocks.send).not.toHaveBeenCalled();
			} finally {
				if (originalS3Env.bucket === undefined) {
					delete process.env.S3_BUCKET;
				} else {
					process.env.S3_BUCKET = originalS3Env.bucket;
				}
				if (originalS3Env.accessKeyId === undefined) {
					delete process.env.S3_ACCESS_KEY_ID;
				} else {
					process.env.S3_ACCESS_KEY_ID = originalS3Env.accessKeyId;
				}
				if (originalS3Env.secretAccessKey === undefined) {
					delete process.env.S3_SECRET_ACCESS_KEY;
				} else {
					process.env.S3_SECRET_ACCESS_KEY = originalS3Env.secretAccessKey;
				}
			}
		});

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
