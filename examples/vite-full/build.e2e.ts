import { access, readFile, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { runProjectDbMigrations } from "../../apps/builder/src/services/db-migrations.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("vite-full build", () => {
	const ctx = createE2EContext({
		testSuiteName: "vite-full",
		projectDirname: import.meta.dirname,
	});

	function getDatabaseId(): string {
		const dbBinding = ctx.testConfig.dbBindings?.find(
			(binding) => binding.bindingName === "DB",
		);

		if (!dbBinding) {
			throw new Error("Expected a DB binding in the vite-full example");
		}

		return `${ctx.testConfig.organizationId}-${dbBinding.databaseName}`;
	}

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds a Cloudflare Vite project with worker assets", async () => {
		try {
			await rm(ctx.distDir, { recursive: true, force: true });
		} catch {
			// Ignore if it doesn't exist.
		}

		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});

		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);
		expect(result.outputDir).toBe(ctx.distDir);
		expect(result.assetsDir).toBe(join(ctx.distDir, "client"));
		expect(result.assetConfig).toEqual({
			binding: "ASSETS",
			notFoundHandling: "single-page-application",
			runWorkerFirst: ["/api/*", "!/api/docs/*"],
		});

		await expect(
			access(join(ctx.distDir, "ploy-manifest.json")),
		).resolves.toBeUndefined();
		await expect(
			access(join(ctx.distDir, "client", "index.html")),
		).resolves.toBeUndefined();
		await expect(
			access(join(ctx.distDir, "client", "docs", "index.html")),
		).resolves.toBeUndefined();
		await expect(
			access(join(ctx.distDir, "client", "about.html")),
		).resolves.toBeUndefined();
		await expect(
			access(join(ctx.distDir, "client", "api", "docs", "index.html")),
		).resolves.toBeUndefined();

		const aboutHtml = await readFile(
			join(ctx.distDir, "client", "about.html"),
			"utf-8",
		);
		expect(aboutHtml).toContain("Built from React, shipped as HTML");
		expect(aboutHtml).not.toContain('<div id="root"></div>');

		const docsHtml = await readFile(
			join(ctx.distDir, "client", "docs", "index.html"),
			"utf-8",
		);
		expect(docsHtml).toContain("Directory routes work too");
		expect(docsHtml).not.toContain('<div id="root"></div>');

		const manifest = JSON.parse(
			await readFile(join(ctx.distDir, "ploy-manifest.json"), "utf-8"),
		) as { mainModule: string };
		await expect(
			access(join(ctx.distDir, manifest.mainModule)),
		).resolves.toBeUndefined();
	}, 120000);

	test("serves HTML, static assets, SPA fallback, and worker APIs", async () => {
		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);

		// Apply DB migrations as the deploy pipeline does, so the worker's table
		// exists before serving requests.
		await runProjectDbMigrations({
			deploymentId: ctx.testConfig.deploymentId,
			migrationsDir: join(ctx.projectDir, "migrations"),
			organizationId: ctx.testConfig.organizationId,
			databaseBindings: [
				{
					bindingName: "DB",
					databaseId: getDatabaseId(),
				},
			],
		});

		const uploadResult = await uploadToS3(
			ctx.distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
			{
				assetsDir: result.assetsDir,
			},
		);

		expect(uploadResult.success).toBe(true);
		expect(uploadResult.uploadedFiles).toBeGreaterThan(0);

		const homeResponse = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(homeResponse.status).toBe(200);
		expect(await homeResponse.text()).toContain(
			"Ploy Cloudflare Vite Full-Stack App",
		);

		const apiResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/hello`,
		);
		expect(apiResponse.status).toBe(200);
		expect(await apiResponse.json()).toEqual({
			message: "hello from worker",
			pathname: "/api/hello",
			capabilities: ["static assets", "worker routes", "ploy db binding"],
		});

		const createUserResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/users/test`,
			{
				method: "POST",
			},
		);
		expect(createUserResponse.status).toBe(200);
		const createdUserPayload = (await createUserResponse.json()) as {
			success: boolean;
			user: {
				id: number;
				name: string;
				email: string;
				created_at: string;
			};
			count: number;
		};
		expect(createdUserPayload.success).toBe(true);
		expect(createdUserPayload.user.email).toContain("vite-worker-");
		expect(createdUserPayload.count).toBeGreaterThan(0);

		const latestUserResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/users/latest`,
		);
		expect(latestUserResponse.status).toBe(200);
		expect(await latestUserResponse.json()).toEqual({
			success: true,
			user: createdUserPayload.user,
			count: createdUserPayload.count,
		});

		const assetBindingResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/docs-via-assets`,
		);
		expect(assetBindingResponse.status).toBe(200);
		expect(await assetBindingResponse.text()).toContain("Static docs page");

		const docsResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/docs/`,
		);
		expect(docsResponse.status).toBe(200);
		expect(await docsResponse.text()).toContain("Static docs page");

		const aboutResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/about`,
		);
		expect(aboutResponse.status).toBe(200);
		expect(await aboutResponse.text()).toContain("About page");

		const excludedWorkerFirstResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/docs/`,
		);
		expect(excludedWorkerFirstResponse.status).toBe(200);
		expect(await excludedWorkerFirstResponse.text()).toContain(
			"API docs served as an asset",
		);

		const spaResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/settings/profile`,
			{
				headers: {
					Accept: "text/html",
				},
			},
		);
		expect(spaResponse.status).toBe(200);
		expect(await spaResponse.text()).toContain(
			"Ploy Cloudflare Vite Full-Stack App",
		);

		const nonNavigationMissResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/missing-route`,
		);
		expect(nonNavigationMissResponse.status).toBe(404);
		expect(await nonNavigationMissResponse.json()).toEqual({
			error: "Not Found",
			pathname: "/missing-route",
		});

		const missingApiResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/api/missing`,
		);
		expect(missingApiResponse.status).toBe(404);
		expect(await missingApiResponse.json()).toEqual({
			error: "Not Found",
			pathname: "/api/missing",
		});
	}, 120000);
});
