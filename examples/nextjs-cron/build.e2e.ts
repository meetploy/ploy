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

describe("nextjs-cron build", () => {
	const ctx = createE2EContext({
		testSuiteName: "nextjs-cron",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds nextjs-cron project and bundles the worker entry as handlers.js", async () => {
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

		// The deployed worker module is the Next.js server
		const workerPath = join(result.outputDir, "worker.js");
		const workerContent = await readFile(workerPath, "utf-8");
		expect(workerContent).toContain("next");

		// The worker entry must be bundled as the handlers module so its
		// scheduled handler receives cron triggers in production
		expect(result.hasHandlers).toBe(true);
		const handlersPath = join(result.outputDir, "handlers.js");
		const handlersContent = await readFile(handlersPath, "utf-8");
		expect(handlersContent).toContain("scheduled");
		expect(handlersContent).toContain("cron_ticks");
	}, 300000);

	test("delivers cron triggers to the worker scheduled handler", async () => {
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

		// The Next.js app itself serves regular traffic
		const homeResponse = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(homeResponse.status).toBe(200);
		const homeText = await homeResponse.text();
		expect(homeText).toContain("Next.js Cron Example");

		// Deliver a cron trigger through the private handler ingress, the same
		// way the platform does. Public ingress deliberately strips these headers.
		const scheduledTime = Date.now();
		const triggerResponse = await fetch(
			"http://localhost:8081/_ploy/cron/trigger",
			{
				method: "POST",
				headers: {
					"X-Ploy-Cron-Trigger": "true",
					"X-Ploy-Cron-Name": "EVERY_MINUTE",
					"X-Ploy-Cron-Expression": "* * * * *",
					"X-Ploy-Cron-Scheduled-Time": String(scheduledTime),
					"X-Ploy-Host": new URL(ctx.testConfig.deploymentBaseUrl).hostname,
				},
			},
		);

		// Regression guard: the trigger must be handled by the scheduled
		// handler, not fall through to the Next.js fetch handler (which
		// previously produced an HTML error page)
		expect(triggerResponse.headers.get("Content-Type")).toContain(
			"application/json",
		);
		const triggerBody = (await triggerResponse.json()) as {
			success: boolean;
			noRetry: boolean;
			error?: string;
		};
		expect(triggerResponse.status).toBe(200);
		expect(triggerBody).toEqual({ success: true, noRetry: false });

		// The scheduled handler must have run against the real bindings
		const ticksResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/ticks`,
		);
		expect(ticksResponse.status).toBe(200);
		const ticksData = (await ticksResponse.json()) as {
			success: boolean;
			count: number;
			ticks: { cron: string; scheduled_time: number }[];
		};
		expect(ticksData.success).toBe(true);
		expect(ticksData.count).toBeGreaterThanOrEqual(1);
		const tick = ticksData.ticks.at(-1);
		expect(tick?.cron).toBe("* * * * *");
		expect(tick?.scheduled_time).toBe(scheduledTime);
	}, 300000);
});
