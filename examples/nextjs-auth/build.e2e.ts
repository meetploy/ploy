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

/**
 * Extract session token from Set-Cookie header
 */
function extractSessionToken(setCookieHeader: string | null): string | null {
	if (!setCookieHeader) return null;
	const match = setCookieHeader.match(/ploy_session=([^;]+)/);
	return match ? match[1] : null;
}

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

	test("signup creates new user and returns session", async () => {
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
		};

		expect(signupData.user).toBeDefined();
		expect(signupData.user.email).toBe(uniqueEmail);
		expect(signupData.user.metadata?.name).toBe("Test User");

		// Check that session cookie is set (session token is in HttpOnly cookie, not response body)
		const setCookie = signupResponse.headers.get("set-cookie");
		expect(setCookie).toContain("ploy_session=");
	}, 60000);

	test("signin with valid credentials returns session", async () => {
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
		};

		expect(signinData.user.email).toBe(uniqueEmail);

		// Check that session cookie is set (session token is in HttpOnly cookie, not response body)
		const setCookie = signinResponse.headers.get("set-cookie");
		expect(setCookie).toContain("ploy_session=");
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
		const signinData = (await signinResponse.json()) as { message: string };
		expect(signinData.message).toBeDefined();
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

		// Extract session token from Set-Cookie header
		const setCookie = signupResponse.headers.get("set-cookie");
		const sessionToken = extractSessionToken(setCookie);
		expect(sessionToken).toBeTruthy();

		// Call me endpoint with session token cookie
		const meResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/me`,
			{
				headers: {
					Cookie: `ploy_session=${sessionToken}`,
				},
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

	test("signout clears session", async () => {
		const uniqueEmail = `signout-${Date.now()}@example.com`;

		// Sign up to get session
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

		// Extract session token from Set-Cookie header
		const signupSetCookie = signupResponse.headers.get("set-cookie");
		const sessionToken = extractSessionToken(signupSetCookie);
		expect(sessionToken).toBeTruthy();

		// Sign out
		const signoutResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/signout`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: `ploy_session=${sessionToken}`,
				},
				body: JSON.stringify({}),
			},
		);

		expect(signoutResponse.status).toBe(200);
		const signoutData = (await signoutResponse.json()) as { success: boolean };
		expect(signoutData.success).toBe(true);

		// Check that session cookie is cleared
		const setCookie = signoutResponse.headers.get("set-cookie");
		expect(setCookie).toContain("ploy_session=");

		// Verify session no longer works
		const meResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/_ploy/auth/me`,
			{
				headers: {
					Cookie: `ploy_session=${sessionToken}`,
				},
			},
		);

		expect(meResponse.status).toBe(401);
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
		const duplicateData = (await duplicateResponse.json()) as {
			message: string;
		};
		expect(duplicateData.message).toContain("already exists");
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
		const signupData = (await signupResponse.json()) as { message: string };
		expect(signupData.message).toContain("at least 8 characters");
	}, 60000);
});
