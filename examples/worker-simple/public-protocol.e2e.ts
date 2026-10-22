import { rm } from "fs/promises";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// In production a reverse proxy terminates TLS and forwards plain HTTP to the
// handler, so workerd only ever sees an http:// request URL. PUBLIC_PROTOCOL
// tells the handler what the edge actually serves; this suite emulates that
// production edge locally by starting the handler with PUBLIC_PROTOCOL=https
// while still connecting over plain HTTP.

describe("public protocol (e2e)", () => {
	const ctx = createE2EContext({
		testSuiteName: "public-protocol",
		projectDirname: import.meta.dirname,
		handlerEnv: { PUBLIC_PROTOCOL: "https" },
	});

	const httpsBaseUrl = ctx.testConfig.deploymentBaseUrl.replace(
		"http://",
		"https://",
	);

	beforeAll(async () => {
		await setupE2EServices(ctx);

		await rm(ctx.distDir, { recursive: true, force: true }).catch(() => {});
		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(result.success).toBe(true);

		const upload = await uploadToS3(
			result.outputDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(upload.success).toBe(true);
	}, 180000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("worker sees the public https URL", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/echo-url?page=2`,
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			url: `${httpsBaseUrl}/echo-url?page=2`,
			forwardedProto: "https",
			method: "GET",
		});
	}, 60000);

	test("rewriting the protocol preserves method, headers and body", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/echo-url`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ orderId: "order-id" }),
			},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			url: `${httpsBaseUrl}/echo-url`,
			forwardedProto: "https",
			method: "POST",
			body: JSON.stringify({ orderId: "order-id" }),
		});
	}, 60000);

	test("serves ordinary requests unchanged", async () => {
		const response = await fetch(ctx.testConfig.deploymentBaseUrl);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ message: "hello world" });
	}, 60000);
});
