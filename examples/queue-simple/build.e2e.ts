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

async function waitForQueueMessageProcessing(
	messageId: string,
	timeoutMs = 30000,
): Promise<typeof db.query.queueMessage.$inferSelect | null> {
	const startTime = Date.now();

	while (Date.now() - startTime < timeoutMs) {
		const message = await db.query.queueMessage.findFirst({
			where: { id: messageId },
		});

		if (message?.status === "acknowledged") {
			return message;
		}

		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});
	}

	return null;
}

async function waitForQueueMessagesProcessing(
	messageIds: string[],
	timeoutMs = 30000,
): Promise<Array<typeof db.query.queueMessage.$inferSelect | null>> {
	return await Promise.all(
		messageIds.map((messageId) =>
			waitForQueueMessageProcessing(messageId, timeoutMs),
		),
	);
}

describe("queue-simple build", () => {
	const ctx = createE2EContext({
		testSuiteName: "queue-simple",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 90000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds queue worker project", async () => {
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
		const text = await response.text();
		expect(text).toContain("Queue Simple Example");
	}, 120000);

	test("sends message to queue via /send endpoint", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/send`);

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

	test("processes queued messages through the broker and acknowledges them", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/send`);

		expect(response.status).toBe(200);
		const data = (await response.json()) as { messageId: string };
		expect(data.messageId).toBeDefined();

		const message = await waitForQueueMessageProcessing(data.messageId);

		expect(message).not.toBeNull();
		expect(message?.status).toBe("acknowledged");
		expect(message?.acknowledgedAt).toBeTruthy();
	}, 45000);

	test("sends delayed message to queue via /send-delayed endpoint", async () => {
		const beforeSend = new Date();

		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/send-delayed`,
		);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.messageId).toBeDefined();

		// Verify message was created with delay
		const message = await db.query.queueMessage.findFirst({
			where: { id: data.messageId },
		});
		expect(message).toBeDefined();
		expect(message?.payload).toEqual({ task: "delayed" });

		// Message should be visible at least 4 seconds in the future
		const visibleAt = new Date(message!.visibleAt);
		const expectedMinVisible = new Date(beforeSend.getTime() + 4000);
		expect(visibleAt.getTime()).toBeGreaterThanOrEqual(
			expectedMinVisible.getTime(),
		);
	}, 30000);

	test("sends batch of messages via /batch endpoint", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/batch`);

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

	test("processes a full queue batch immediately when max_items is reached", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/batch`);

		expect(response.status).toBe(200);
		const data = (await response.json()) as { messageIds: string[] };

		const messages = await waitForQueueMessagesProcessing(
			data.messageIds,
			30000,
		);

		expect(messages).toHaveLength(3);
		for (const message of messages) {
			expect(message).not.toBeNull();
			expect(message?.status).toBe("acknowledged");
		}
	}, 45000);
});
