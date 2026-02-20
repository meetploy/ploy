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

describe("fs-simple build", () => {
	const ctx = createE2EContext({
		testSuiteName: "fs-simple",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 90000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds fs worker project", async () => {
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
		expect(text).toBe("FS Test Worker");
	}, 120000);

	test("puts and gets a file", async () => {
		// Put a file
		const putResponse = await fetch(`${ctx.testConfig.deploymentBaseUrl}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "test-file.txt",
				value: "hello-fs",
				contentType: "text/plain",
			}),
		});

		expect(putResponse.status).toBe(200);
		const putData = await putResponse.json();
		expect(putData.success).toBe(true);

		// Get the file
		const getResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/get?key=test-file.txt`,
		);

		expect(getResponse.status).toBe(200);
		expect(getResponse.headers.get("Content-Type")).toContain("text/plain");
		const body = await getResponse.text();
		expect(body).toBe("hello-fs");
	}, 30000);

	test("returns 404 for missing file", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/get?key=nonexistent-file`,
		);

		expect(response.status).toBe(404);
	}, 30000);

	test("deletes a file and verifies removal", async () => {
		// Put a file first
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "delete-me.txt",
				value: "temporary",
				contentType: "text/plain",
			}),
		});

		// Delete it
		const deleteResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/delete`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ key: "delete-me.txt" }),
			},
		);

		expect(deleteResponse.status).toBe(200);
		const deleteData = await deleteResponse.json();
		expect(deleteData.success).toBe(true);

		// Verify it's gone
		const getResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/get?key=delete-me.txt`,
		);

		expect(getResponse.status).toBe(404);
	}, 30000);

	test("lists files", async () => {
		// Put some files
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "list-test/file1.txt",
				value: "content1",
				contentType: "text/plain",
			}),
		});

		await fetch(`${ctx.testConfig.deploymentBaseUrl}/put`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				key: "list-test/file2.txt",
				value: "content2",
				contentType: "text/plain",
			}),
		});

		// List with prefix
		const listResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/list?prefix=list-test/`,
		);

		expect(listResponse.status).toBe(200);
		const listData = await listResponse.json();
		expect(listData.keys).toBeDefined();
		expect(listData.keys.length).toBeGreaterThanOrEqual(2);

		const keys = listData.keys.map((k: { key: string }) => k.key);
		expect(keys).toContain("list-test/file1.txt");
		expect(keys).toContain("list-test/file2.txt");
	}, 30000);
});
