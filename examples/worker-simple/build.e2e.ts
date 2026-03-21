import { access, readFile, rm } from "fs/promises";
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

interface StoredLiveLog {
	message: {
		message?: string;
		payload?: unknown;
	};
	metadata?: {
		source?: string;
	};
	traceId?: string | null;
}

async function waitForDeploymentLogs(
	deploymentId: string,
	predicate: (logs: StoredLiveLog[]) => boolean,
	timeoutMs = 15000,
): Promise<StoredLiveLog[]> {
	const startTime = Date.now();

	while (Date.now() - startTime < timeoutMs) {
		const logs = (await db.query.liveLog.findMany({
			where: { deploymentId },
		})) as StoredLiveLog[];
		if (predicate(logs)) {
			return logs;
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});
	}

	throw new Error(`Timed out waiting for logs for deployment ${deploymentId}`);
}

describe("worker-simple build", () => {
	const ctx = createE2EContext({
		testSuiteName: "worker-simple",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds simple worker project", async () => {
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
		expect(content).toContain("hello world");
	}, 120000);

	test("runs worker via handler", async () => {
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
		const data = (await response.json()) as { message: string; id: string };
		expect(data.message).toBe("hello world");
		expect(data.id).toBeDefined();
	}, 120000);

	test("persists worker and wrapper debug logs with the correct source metadata", async () => {
		const traceId = `trace-worker-simple-${Date.now()}`;

		const response = await fetch(ctx.testConfig.deploymentBaseUrl, {
			headers: {
				"X-Trace-Id": traceId,
			},
		});

		expect(response.status).toBe(200);

		const logs = await waitForDeploymentLogs(
			ctx.testConfig.deploymentId,
			(entries) => {
				const workerDebugLog = entries.find(
					(entry) =>
						entry.traceId === traceId &&
						entry.message.message === "PLOY_WORKER_DEBUG_TEST" &&
						entry.metadata?.source === "worker",
				);
				const wrapperDebugLog = entries.find(
					(entry) =>
						entry.traceId === traceId &&
						entry.message.message === "injectBindings ready" &&
						entry.metadata?.source !== "worker",
				);
				return !!workerDebugLog && !!wrapperDebugLog;
			},
		);

		const workerDebugLog = logs.find(
			(entry) =>
				entry.traceId === traceId &&
				entry.message.message === "PLOY_WORKER_DEBUG_TEST",
		);
		const wrapperDebugLog = logs.find(
			(entry) =>
				entry.traceId === traceId &&
				entry.message.message === "injectBindings ready",
		);

		expect(workerDebugLog).toMatchObject({
			message: {
				message: "PLOY_WORKER_DEBUG_TEST",
				payload: {
					route: "/",
				},
			},
			metadata: {
				source: "worker",
			},
			traceId,
		});
		expect(wrapperDebugLog).toMatchObject({
			message: {
				message: "injectBindings ready",
				payload: {
					shouldInjectBindings: false,
				},
			},
			traceId,
		});
		expect(wrapperDebugLog?.metadata?.source).toBeUndefined();
	}, 120000);
});
