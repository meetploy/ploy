import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("worker-service-binding build", () => {
	const ctx = createE2EContext({
		testSuiteName: "worker-service-binding",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
		const build = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(build.error).toBeUndefined();
		const upload = await uploadToS3(
			ctx.distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(upload.success).toBe(true);
	}, 180000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	}, 120000);

	test("invokes the bound deployment through the binding", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/call`);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			status: 200,
			body: { ok: true, path: "/inner" },
		});
	}, 60000);

	test("forwards a request object through the binding", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/forward`,
			{
				headers: { "X-Test-Header": "kept" },
			},
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, path: "/inner" });
	}, 60000);

	test("breaks a binding loop instead of recursing forever", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/loop`);
		expect(response.status).toBe(508);
		expect(await response.text()).toContain("Service binding loop detected");
	}, 60000);
});
