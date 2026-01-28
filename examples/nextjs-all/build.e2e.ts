import { access, readFile, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("nextjs-all build", () => {
	const ctx = createE2EContext({
		testSuiteName: "nextjs-all",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds nextjs-all project with handlers", async () => {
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

		// Verify handlers.js was bundled (queue/workflow handlers from src/ploy.ts)
		expect(result.hasHandlers).toBe(true);
		const handlersPath = join(result.outputDir, "handlers.js");
		await expect(access(handlersPath)).resolves.toBeUndefined();

		const handlersContent = await readFile(handlersPath, "utf-8");
		// Should contain our queue message handler code
		expect(handlersContent).toContain("message");
		// Should contain our workflow handler code
		expect(handlersContent).toContain("workflows");
		expect(handlersContent).toContain("data_processing");
	}, 300000);

	test("runs nextjs-all and can initialize database", async () => {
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
		expect(homeText).toContain("Next.js All Features Example");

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

	test("can send messages to queue via API", async () => {
		// Send a message to the queue
		const sendResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/queue`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "test_action",
					data: { foo: "bar", timestamp: Date.now() },
				}),
			},
		);

		expect(sendResponse.status).toBe(200);
		const sendData = (await sendResponse.json()) as {
			success: boolean;
			messageId: string;
		};
		expect(sendData.success).toBe(true);
		expect(sendData.messageId).toBeDefined();
		expect(typeof sendData.messageId).toBe("string");

		// Verify the message was processed by checking the processed_messages table
		// Poll for up to 10 seconds since queue processing is async
		let processed = false;
		for (let i = 0; i < 20; i++) {
			const processedResponse = await fetch(
				`${ctx.testConfig.deploymentBaseUrl}/api/queue/processed`,
			);
			const processedData = (await processedResponse.json()) as {
				success: boolean;
				messages: Array<{ message_id: string; payload: unknown }>;
			};

			if (
				processedData.success &&
				processedData.messages.some((m) => m.message_id === sendData.messageId)
			) {
				processed = true;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 500));
		}

		expect(processed).toBe(true);
	}, 60000);

	test("can trigger workflow via API", async () => {
		// Trigger a workflow
		const triggerResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/workflow`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "double",
					value: 21,
				}),
			},
		);

		expect(triggerResponse.status).toBe(200);
		const triggerData = (await triggerResponse.json()) as {
			success: boolean;
			executionId: string;
		};
		expect(triggerData.success).toBe(true);
		expect(triggerData.executionId).toBeDefined();
		expect(typeof triggerData.executionId).toBe("string");

		// Check workflow status (it may still be running or completed)
		const statusResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/workflow?executionId=${triggerData.executionId}`,
		);
		expect(statusResponse.status).toBe(200);

		const statusData = (await statusResponse.json()) as {
			success: boolean;
			execution: {
				id: string;
				status: string;
			};
		};
		expect(statusData.success).toBe(true);
		expect(statusData.execution).toBeDefined();
		expect(statusData.execution.id).toBe(triggerData.executionId);
	}, 60000);
});
