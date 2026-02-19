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
		// Set a value
		const setResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/set`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					key: "test-key",
					value: "hello-cache",
					ttl: 60,
				}),
			},
		);

		expect(setResponse.status).toBe(200);
		const setData = await setResponse.json();
		expect(setData.success).toBe(true);

		// Get the value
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

	test("deletes a cache value", async () => {
		// Set a value first
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "delete-me",
				value: "temporary",
				ttl: 60,
			}),
		});

		// Delete it
		const deleteResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/delete`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ key: "delete-me" }),
			},
		);

		expect(deleteResponse.status).toBe(200);
		const deleteData = await deleteResponse.json();
		expect(deleteData.success).toBe(true);

		// Verify it's gone
		const getResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/get?key=delete-me`,
		);

		expect(getResponse.status).toBe(200);
		const getData = await getResponse.json();
		expect(getData.value).toBeNull();
	}, 30000);

	test("overwrites existing cache value", async () => {
		// Set initial value
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "overwrite-key",
				value: "original",
				ttl: 60,
			}),
		});

		// Overwrite with new value
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/set`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "overwrite-key",
				value: "updated",
				ttl: 60,
			}),
		});

		// Verify updated value
		const getResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/get?key=overwrite-key`,
		);

		expect(getResponse.status).toBe(200);
		const getData = await getResponse.json();
		expect(getData.value).toBe("updated");
	}, 30000);
});
