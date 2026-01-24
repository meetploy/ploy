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

describe("nextjs-auth build", () => {
	const ctx = createE2EContext({
		testSuiteName: "nextjs-auth",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds nextjs-auth project", async () => {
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

		// Verify worker.js exists and contains Next.js code
		const workerPath = join(result.outputDir, "worker.js");
		const workerContent = await readFile(workerPath, "utf-8");
		expect(workerContent).toContain("next");
	}, 300000);

	test("runs nextjs-auth and home page loads", async () => {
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

		// Test the home page loads
		const homeResponse = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(homeResponse.status).toBe(200);
		const homeText = await homeResponse.text();
		expect(homeText).toContain("Next.js Auth Example");
	}, 300000);

	test("signup creates new user and returns tokens", async () => {
		const uniqueEmail = `test-${Date.now()}@example.com`;

		const signupResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signup`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: uniqueEmail,
					password: "testpassword123",
					metadata: { name: "Test User" },
				}),
			},
		);

		expect(signupResponse.status).toBe(200);
		const signupData = (await signupResponse.json()) as {
			user: { id: string; email: string; metadata: Record<string, unknown> };
			accessToken: string;
			refreshToken: string;
		};

		expect(signupData.user).toBeDefined();
		expect(signupData.user.email).toBe(uniqueEmail);
		expect(signupData.user.metadata?.name).toBe("Test User");
		expect(signupData.accessToken).toBeDefined();
		expect(signupData.refreshToken).toBeDefined();
	}, 60000);

	test("signin with valid credentials returns tokens", async () => {
		const uniqueEmail = `signin-${Date.now()}@example.com`;
		const password = "testpassword123";

		// First sign up
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signup`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: uniqueEmail, password }),
		});

		// Then sign in
		const signinResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signin`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email: uniqueEmail, password }),
			},
		);

		expect(signinResponse.status).toBe(200);
		const signinData = (await signinResponse.json()) as {
			user: { id: string; email: string };
			accessToken: string;
			refreshToken: string;
		};

		expect(signinData.user.email).toBe(uniqueEmail);
		expect(signinData.accessToken).toBeDefined();
		expect(signinData.refreshToken).toBeDefined();
	}, 60000);

	test("signin with invalid credentials returns error", async () => {
		const signinResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signin`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: "nonexistent@example.com",
					password: "wrongpassword",
				}),
			},
		);

		expect(signinResponse.status).toBe(401);
		const signinData = (await signinResponse.json()) as { error: string };
		expect(signinData.error).toBeDefined();
	}, 60000);

	test("me endpoint returns user with valid token", async () => {
		const uniqueEmail = `me-${Date.now()}@example.com`;

		// Sign up to get token
		const signupResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signup`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: uniqueEmail,
					password: "testpassword123",
				}),
			},
		);

		const { accessToken } = (await signupResponse.json()) as {
			accessToken: string;
		};

		// Call me endpoint
		const meResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/me`,
			{
				headers: { Authorization: `Bearer ${accessToken}` },
			},
		);

		expect(meResponse.status).toBe(200);
		const meData = (await meResponse.json()) as {
			user: { id: string; email: string };
		};
		expect(meData.user.email).toBe(uniqueEmail);
	}, 60000);

	test("me endpoint returns error without token", async () => {
		const meResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/me`,
		);

		expect(meResponse.status).toBe(401);
	}, 60000);

	test("refresh endpoint returns new tokens", async () => {
		const uniqueEmail = `refresh-${Date.now()}@example.com`;

		// Sign up to get tokens
		const signupResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signup`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: uniqueEmail,
					password: "testpassword123",
				}),
			},
		);

		const { refreshToken: oldRefreshToken } = (await signupResponse.json()) as {
			refreshToken: string;
		};

		// Refresh tokens
		const refreshResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/refresh`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ refreshToken: oldRefreshToken }),
			},
		);

		expect(refreshResponse.status).toBe(200);
		const refreshData = (await refreshResponse.json()) as {
			accessToken: string;
			refreshToken: string;
		};
		expect(refreshData.accessToken).toBeDefined();
		expect(refreshData.refreshToken).toBeDefined();
	}, 60000);

	test("signout revokes refresh token", async () => {
		const uniqueEmail = `signout-${Date.now()}@example.com`;

		// Sign up to get tokens
		const signupResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signup`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: uniqueEmail,
					password: "testpassword123",
				}),
			},
		);

		const { refreshToken } = (await signupResponse.json()) as {
			refreshToken: string;
		};

		// Sign out
		const signoutResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signout`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ refreshToken }),
			},
		);

		expect(signoutResponse.status).toBe(200);
		const signoutData = (await signoutResponse.json()) as { success: boolean };
		expect(signoutData.success).toBe(true);

		// Verify refresh token no longer works
		const refreshResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/refresh`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ refreshToken }),
			},
		);

		expect(refreshResponse.status).toBe(401);
	}, 60000);

	test("duplicate signup returns conflict error", async () => {
		const uniqueEmail = `duplicate-${Date.now()}@example.com`;

		// First signup
		await fetch(`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signup`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email: uniqueEmail,
				password: "testpassword123",
			}),
		});

		// Second signup with same email
		const duplicateResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signup`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: uniqueEmail,
					password: "differentpassword",
				}),
			},
		);

		expect(duplicateResponse.status).toBe(409);
		const duplicateData = (await duplicateResponse.json()) as { error: string };
		expect(duplicateData.error).toContain("already exists");
	}, 60000);

	test("signup with weak password returns error", async () => {
		const signupResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signup`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: `weak-${Date.now()}@example.com`,
					password: "short",
				}),
			},
		);

		expect(signupResponse.status).toBe(400);
		const signupData = (await signupResponse.json()) as { error: string };
		expect(signupData.error).toContain("8 characters");
	}, 60000);
});
