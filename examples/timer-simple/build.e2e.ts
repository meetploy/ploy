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

describe("timer-simple build", () => {
	const ctx = createE2EContext({
		testSuiteName: "timer-simple",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 90000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds timer worker project", async () => {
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
		expect(content).toContain("timer");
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
		const text = await response.text();
		expect(text).toContain("Timer Simple Example");
	}, 120000);

	test("sets a timer via /set endpoint", async () => {
		const scheduledTime = Date.now() + 60000;
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "build-test-timer-1",
				delayMs: 60000,
				payload: { msg: "hello from build test" },
			}),
		});

		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			success: boolean;
			id: string;
			scheduledTime: number;
		};
		expect(data.success).toBe(true);
		expect(data.id).toBe("build-test-timer-1");
		expect(data.scheduledTime).toBeGreaterThanOrEqual(scheduledTime - 1000);

		// Verify timer entry was created in database
		const timerBinding = ctx.testConfig.timerBindings?.[0];
		expect(timerBinding).toBeDefined();
		expect(timerBinding!.timerId).toBeDefined();

		const entry = await db.query.timerEntry.findFirst({
			where: {
				timerId: timerBinding!.timerId!,
				id: "build-test-timer-1",
			},
		});
		expect(entry).toBeDefined();
		expect(entry?.payload).toEqual({ msg: "hello from build test" });
	}, 30000);

	test("gets a timer via /get endpoint", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/get`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "build-test-timer-1" }),
		});

		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			timer: { id: string; scheduledTime: number; payload: unknown } | null;
		};
		expect(data.timer).not.toBeNull();
		expect(data.timer!.id).toBe("build-test-timer-1");
		expect(data.timer!.payload).toEqual({ msg: "hello from build test" });
	}, 30000);

	test("deletes a timer via /delete endpoint", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/delete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "build-test-timer-1" }),
		});

		expect(response.status).toBe(200);

		// Verify timer is no longer retrievable
		const getResponse = await fetch(`${ctx.testConfig.deploymentBaseUrl}/get`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "build-test-timer-1" }),
		});

		expect(getResponse.status).toBe(200);
		const data = (await getResponse.json()) as { timer: unknown };
		expect(data.timer).toBeNull();
	}, 30000);
});
