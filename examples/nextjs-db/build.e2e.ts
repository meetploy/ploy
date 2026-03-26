import { readFile, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("nextjs-db build", () => {
	const ctx = createE2EContext({
		testSuiteName: "nextjs-db",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds nextjs-db project", async () => {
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

		// Verify worker.js exists and contains Next.js code
		const workerPath = join(result.outputDir, "worker.js");
		const workerContent = await readFile(workerPath, "utf-8");
		expect(workerContent).toContain("next");
	}, 300000);

	test("runs nextjs-db and can initialize database", async () => {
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

		// Test the home page loads
		const homeResponse = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(homeResponse.status).toBe(200);
		const homeText = await homeResponse.text();
		expect(homeText).toContain("Next.js DB Example");

		// Initialize the database via API
		const initResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/init`,
		);
		expect(initResponse.status).toBe(200);

		const initData = (await initResponse.json()) as {
			success: boolean;
			message: string;
		};
		expect(initData.success).toBe(true);
		expect(initData.message).toBe("Database initialized");
	}, 300000);

	test("can create and query users via API", async () => {
		// Use unique email to avoid conflicts with previous test runs
		const uniqueEmail = `test-${Date.now()}@example.com`;

		// Create a user via POST /api/users
		const createResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/users`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "Test User",
					email: uniqueEmail,
				}),
			},
		);

		expect(createResponse.status).toBe(200);
		const createData = (await createResponse.json()) as {
			success: boolean;
			meta: { rows_written: number };
		};
		expect(createData.success).toBe(true);
		expect(createData.meta.rows_written).toBe(1);

		// Query users via GET /api/users
		const usersResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/users`,
		);
		expect(usersResponse.status).toBe(200);

		const usersData = (await usersResponse.json()) as {
			success: boolean;
			users: Array<{ id: number; name: string; email: string }>;
			count: number;
		};
		expect(usersData.success).toBe(true);
		expect(usersData.count).toBeGreaterThan(0);
		expect(usersData.users).toBeInstanceOf(Array);

		// Verify our user is in the list
		const testUser = usersData.users.find((u) => u.email === uniqueEmail);
		expect(testUser).toBeDefined();
		expect(testUser?.name).toBe("Test User");
	}, 60000);

	test("environment variables are accessible via process.env and env.vars", async () => {
		// Test the /api/env endpoint which reads from both process.env and env.vars
		const envResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/env`,
		);
		expect(envResponse.status).toBe(200);

		const envData = (await envResponse.json()) as {
			processEnv: {
				APP_NAME: string | null;
				CUSTOM_GREETING: string | null;
			};
			envVars: Record<string, string> | null;
		};

		// Verify env vars are available via process.env (for frameworks like Next.js)
		expect(envData.processEnv.APP_NAME).toBe("nextjs-db-test");
		expect(envData.processEnv.CUSTOM_GREETING).toBe("hello-from-ploy");

		// Verify env vars are also available via env.vars (Ploy bindings)
		expect(envData.envVars).not.toBeNull();
		expect(envData.envVars?.APP_NAME).toBe("nextjs-db-test");
		expect(envData.envVars?.CUSTOM_GREETING).toBe("hello-from-ploy");
	}, 60000);

	test("getPloyContext works in Server Components", async () => {
		// Use unique email to avoid conflicts with previous test runs
		const uniqueEmail = `pageuser-${Date.now()}@example.com`;

		// Create another user so the page can display it
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/api/users`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Page User",
				email: uniqueEmail,
			}),
		});

		// Load the home page which uses getPloyContext in a Server Component
		const pageResponse = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(pageResponse.status).toBe(200);

		const pageText = await pageResponse.text();
		// The page should show users from the database (at least the one we just created)
		expect(pageText).toContain("Page User");
	}, 60000);
});
