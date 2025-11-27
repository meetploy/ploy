import { exec, spawn } from "child_process";
import { access, readFile, rm } from "fs/promises";
import { join } from "path";
import { promisify } from "util";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/worker/src/services/build.js";
import { uploadToS3 } from "../../apps/worker/src/services/upload.js";
import { db, eq, tables } from "../../packages/db/src/index.js";

const execAsync = promisify(exec);

// Test constants
const TEST_ORG_ID = "e2e-simple-ai-org";
const TEST_PROJECT_ID = "e2e-simple-ai-project";
const TEST_DEPLOYMENT_ID = "e2e-simple-ai-deployment";
const TEST_DEPLOYMENT_URL = "e2e-simple-ai";

// Helper to wait for service to be ready
async function waitForService(url: string, timeout = 30000): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		try {
			const response = await fetch(url);
			if (response.ok) {
				return true;
			}
		} catch {
			// Service not ready yet
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});
	}
	return false;
}

describe("simple-ai build", () => {
	const projectDir = join(import.meta.dirname, ".");
	const distDir = join(projectDir, "dist");
	const repoRoot = join(import.meta.dirname, "../..");

	let internalProcess: ReturnType<typeof spawn> | null = null;
	let handlerProcess: ReturnType<typeof spawn> | null = null;

	beforeAll(async () => {
		// Start internal service
		console.log("Starting internal service...");
		internalProcess = spawn("pnpm", ["--filter", "internal", "run", "start"], {
			cwd: repoRoot,
			env: { ...process.env, NODE_ENV: "test" },
			stdio: ["ignore", "pipe", "pipe"],
		});

		internalProcess.stdout?.on("data", (data) => {
			console.log(`[internal] ${data.toString().trim()}`);
		});

		internalProcess.stderr?.on("data", (data) => {
			console.error(`[internal] ${data.toString().trim()}`);
		});

		// Start handler service
		console.log("Starting handler service...");
		handlerProcess = spawn("pnpm", ["--filter", "handler", "run", "start"], {
			cwd: repoRoot,
			env: {
				...process.env,
				NODE_ENV: "test",
				S3_BUCKET: "ploy",
				S3_ENDPOINT: "http://localhost:9000",
				S3_REGION: "us-east-1",
				S3_ACCESS_KEY_ID: "minioadmin",
				S3_SECRET_ACCESS_KEY: "minioadmin",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});

		handlerProcess.stdout?.on("data", (data) => {
			console.log(`[handler] ${data.toString().trim()}`);
		});

		handlerProcess.stderr?.on("data", (data) => {
			console.error(`[handler] ${data.toString().trim()}`);
		});

		// Wait for services to be ready
		console.log("Waiting for internal service...");
		const internalReady = await waitForService("http://localhost:4003/");
		expect(internalReady).toBe(true);

		console.log("Waiting for handler service...");
		const handlerReady = await waitForService("http://localhost:8080/");
		expect(handlerReady).toBe(true);

		console.log("Services are ready!");
	}, 60000);

	afterAll(async () => {
		// Stop services
		if (handlerProcess) {
			console.log("Stopping handler service...");
			handlerProcess.kill("SIGTERM");
			await new Promise((resolve) => {
				setTimeout(resolve, 1000);
			});
			if (!handlerProcess.killed) {
				handlerProcess.kill("SIGKILL");
			}
		}

		if (internalProcess) {
			console.log("Stopping internal service...");
			internalProcess.kill("SIGTERM");
			await new Promise((resolve) => {
				setTimeout(resolve, 1000);
			});
			if (!internalProcess.killed) {
				internalProcess.kill("SIGKILL");
			}
		}

		// Kill any remaining workerd processes
		try {
			await execAsync("pgrep -f workerd | xargs kill -9 2>/dev/null || true");
		} catch {
			// Ignore errors - process might already be dead
		}

		// Kill any remaining processes on port 4003 (internal service)
		try {
			await execAsync("lsof -ti:4003 | xargs kill -9 2>/dev/null || true");
		} catch {
			// Ignore errors - process might already be dead
		}

		// Clean up build artifacts
		try {
			await rm(distDir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors
		}

		// Clean up database entries
		try {
			await db
				.delete(tables.deployment)
				.where(eq(tables.deployment.id, TEST_DEPLOYMENT_ID));
			await db
				.delete(tables.project)
				.where(eq(tables.project.id, TEST_PROJECT_ID));
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, TEST_ORG_ID));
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

		// Insert organization record
		await db
			.insert(tables.organization)
			.values({
				id: TEST_ORG_ID,
				name: "E2E Test Organization",
			})
			.onConflictDoNothing();

		// Insert project record
		await db
			.insert(tables.project)
			.values({
				id: TEST_PROJECT_ID,
				name: "E2E Simple Worker",
				organizationId: TEST_ORG_ID,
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

		// Upload to S3 (now that deployment record exists for logs)
		// Set S3 environment variables for upload
		process.env.S3_BUCKET = "ploy";
		process.env.S3_ENDPOINT = "http://localhost:9000";
		process.env.S3_REGION = "us-east-1";
		process.env.S3_ACCESS_KEY_ID = "minioadmin";
		process.env.S3_SECRET_ACCESS_KEY = "minioadmin";

		const uploadResult = await uploadToS3(
			distDir,
			TEST_PROJECT_ID,
			TEST_DEPLOYMENT_ID,
			"dynamic",
		);

		expect(uploadResult.success).toBe(true);
		expect(uploadResult.uploadedFiles).toBeGreaterThan(0);

		// Make HTTP request to handler
		const url = `http://${TEST_DEPLOYMENT_URL}.ploy.localtest.me:8080`;
		const response = await fetch(url);

		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toBe("hi!");
	}, 120000);

	test("routes AI requests through proxy", async () => {
		// Build the worker first (reuse existing build if available)
		const result = await buildFromDirectory({
			projectDir,
			projectKind: "dynamic",
		});
		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);

		// Ensure database records exist
		await db
			.insert(tables.organization)
			.values({
				id: TEST_ORG_ID,
				name: "E2E Test Organization",
			})
			.onConflictDoNothing();

		await db
			.insert(tables.project)
			.values({
				id: TEST_PROJECT_ID,
				name: "E2E Simple Worker",
				organizationId: TEST_ORG_ID,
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

		// Set S3 environment variables
		process.env.S3_BUCKET = "ploy";
		process.env.S3_ENDPOINT = "http://localhost:9000";
		process.env.S3_REGION = "us-east-1";
		process.env.S3_ACCESS_KEY_ID = "minioadmin";
		process.env.S3_SECRET_ACCESS_KEY = "minioadmin";

		const uploadResult = await uploadToS3(
			distDir,
			TEST_PROJECT_ID,
			TEST_DEPLOYMENT_ID,
			"dynamic",
		);
		expect(uploadResult.success).toBe(true);

		// Make HTTP request to AI endpoint with retry for stability
		const url = `http://${TEST_DEPLOYMENT_URL}.ploy.localtest.me:8080/ai`;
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

		// Log response for debugging
		console.log("AI response:", { status: response.status, data });

		// Expect successful response from AI service
		expect(response.status).toBe(200);
		// Verify we got a valid chat completion response
		expect(data).toHaveProperty("choices");
		expect((data as { choices?: unknown[] }).choices).toBeInstanceOf(Array);
		expect((data as { choices: unknown[] }).choices.length).toBeGreaterThan(0);
	}, 120000);
});
