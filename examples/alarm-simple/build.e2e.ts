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

describe("alarm-simple build", () => {
	const ctx = createE2EContext({
		testSuiteName: "alarm-simple",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 90000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds alarm worker project", async () => {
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
		expect(content).toContain("alarm");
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
		expect(text).toContain("Alarm Simple Example");
	}, 120000);

	test("sets an alarm via /set endpoint", async () => {
		const scheduledTime = Date.now() + 60000;
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "build-test-alarm-1",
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
		expect(data.id).toBe("build-test-alarm-1");
		expect(data.scheduledTime).toBeGreaterThanOrEqual(scheduledTime - 1000);

		// Verify alarm entry was created in database
		const alarmBinding = ctx.testConfig.alarmBindings?.[0];
		expect(alarmBinding).toBeDefined();
		expect(alarmBinding!.alarmId).toBeDefined();

		const entry = await db.query.alarmEntry.findFirst({
			where: {
				alarmId: alarmBinding!.alarmId!,
				id: "build-test-alarm-1",
			},
		});
		expect(entry).toBeDefined();
		expect(entry?.payload).toEqual({ msg: "hello from build test" });
	}, 30000);

	test("gets an alarm via /get endpoint", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/get`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "build-test-alarm-1" }),
		});

		expect(response.status).toBe(200);
		const data = (await response.json()) as {
			alarm: { id: string; scheduledTime: number; payload: unknown } | null;
		};
		expect(data.alarm).not.toBeNull();
		expect(data.alarm!.id).toBe("build-test-alarm-1");
		expect(data.alarm!.payload).toEqual({ msg: "hello from build test" });
	}, 30000);

	test("deletes an alarm via /delete endpoint", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/delete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "build-test-alarm-1" }),
		});

		expect(response.status).toBe(200);

		// Verify alarm is no longer retrievable
		const getResponse = await fetch(`${ctx.testConfig.deploymentBaseUrl}/get`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "build-test-alarm-1" }),
		});

		expect(getResponse.status).toBe(200);
		const data = (await getResponse.json()) as { alarm: unknown };
		expect(data.alarm).toBeNull();
	}, 30000);
});
