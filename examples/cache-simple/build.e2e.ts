import { access, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("cache-simple build", () => {
	const ctx = createE2EContext({
		testSuiteName: "cache-simple",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 90000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds cache worker project", async () => {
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
		expect(text).toContain("Cache Test Worker");
	}, 120000);

	test("sets and gets a cache value", async () => {
		const setResponse = await fetch(`${ctx.testConfig.deploymentBaseUrl}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "test-key",
				value: "hello-cache",
			}),
		});

		expect(setResponse.status).toBe(200);
		const setData = await setResponse.json();
		expect(setData.success).toBe(true);

		const getResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/get?key=test-key`,
		);

		expect(getResponse.status).toBe(200);
		const getData = await getResponse.json();
		expect(getData.key).toBe("test-key");
		expect(getData.value).toBe("hello-cache");
	}, 30000);

	test("returns null for missing key", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/get?key=nonexistent-key`,
		);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.key).toBe("nonexistent-key");
		expect(data.value).toBeNull();
	}, 30000);

	test("overwrites existing cache value", async () => {
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "overwrite-key",
				value: "original",
			}),
		});

		await fetch(`${ctx.testConfig.deploymentBaseUrl}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "overwrite-key",
				value: "updated",
			}),
		});

		const getResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/get?key=overwrite-key`,
		);

		expect(getResponse.status).toBe(200);
		const getData = await getResponse.json();
		expect(getData.value).toBe("updated");
	}, 30000);

	test("entry expires after its ttl", async () => {
		const setResponse = await fetch(`${ctx.testConfig.deploymentBaseUrl}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "ephemeral",
				value: "soon-gone",
				ttl: 1,
			}),
		});
		expect(setResponse.status).toBe(200);

		// Immediately available
		let getResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/get?key=ephemeral`,
		);
		let getData = await getResponse.json();
		expect(getData.value).toBe("soon-gone");

		// Expired after the ttl elapses
		await new Promise((resolve) => setTimeout(resolve, 2000));

		getResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/get?key=ephemeral`,
		);
		getData = await getResponse.json();
		expect(getData.value).toBeNull();
	}, 30000);
});
