import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	startPloyDev,
	type PloyDevServer,
} from "../../vitest/setup/e2e-dev.js";

const appPort = 4317;
const dashboardPort = 5317;
const appBaseUrl = `http://localhost:${appPort}`;
const dashboardBaseUrl = `http://localhost:${dashboardPort}`;

describe("vite-full dev", () => {
	let devServer: PloyDevServer | null = null;

	beforeAll(async () => {
		devServer = await startPloyDev({
			projectDir: import.meta.dirname,
			appPort,
			dashboardPort,
		});
	}, 90000);

	afterAll(async () => {
		await devServer?.stop();
	});

	test("exposes .env vars under env.vars, never as bare env.*", async () => {
		const envResponse = await fetch(`${appBaseUrl}/api/env`);
		expect(envResponse.status).toBe(200);
		expect(await envResponse.json()).toEqual({
			// Every `.env` entry is exposed under env.vars.* — nothing is declared.
			appName: "vite-full-demo",
			secretKey: "vite-full-secret-xyz",
			// They must not be reachable as bare env.<VAR> in local dev.
			leakedAppName: null,
			leakedSecretKey: null,
		});
	}, 30000);

	test("serves the app and worker routes through ploy dev", async () => {
		const homeResponse = await fetch(`${appBaseUrl}/`);
		expect(homeResponse.status).toBe(200);
		expect(await homeResponse.text()).toContain(
			"Ploy Cloudflare Vite Full-Stack App",
		);

		const apiResponse = await fetch(`${appBaseUrl}/api/hello`);
		expect(apiResponse.status).toBe(200);
		expect(await apiResponse.json()).toEqual({
			message: "hello from worker",
			pathname: "/api/hello",
			capabilities: ["static assets", "worker routes", "ploy db binding"],
		});

		const createUserResponse = await fetch(`${appBaseUrl}/api/users/test`, {
			method: "POST",
		});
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

		const latestUserResponse = await fetch(`${appBaseUrl}/api/users/latest`);
		expect(latestUserResponse.status).toBe(200);
		expect(await latestUserResponse.json()).toEqual({
			success: true,
			user: createdUserPayload.user,
			count: createdUserPayload.count,
		});

		const assetBindingResponse = await fetch(
			`${appBaseUrl}/api/docs-via-assets`,
		);
		expect(assetBindingResponse.status).toBe(200);
		expect(await assetBindingResponse.text()).toContain("Static docs page");

		const docsResponse = await fetch(`${appBaseUrl}/docs/`);
		expect(docsResponse.status).toBe(200);
		expect(await docsResponse.text()).toContain("Static docs page");

		const aboutResponse = await fetch(`${appBaseUrl}/about`);
		expect(aboutResponse.status).toBe(200);
		expect(await aboutResponse.text()).toContain("About page");

		const excludedWorkerFirstResponse = await fetch(`${appBaseUrl}/api/docs/`);
		expect(excludedWorkerFirstResponse.status).toBe(200);
		expect(await excludedWorkerFirstResponse.text()).toContain(
			"API docs served as an asset",
		);

		const spaResponse = await fetch(`${appBaseUrl}/settings/profile`, {
			headers: {
				Accept: "text/html",
			},
		});
		expect(spaResponse.status).toBe(200);
		expect(await spaResponse.text()).toContain(
			"Ploy Cloudflare Vite Full-Stack App",
		);

		const dashboardHealth = await fetch(`${dashboardBaseUrl}/health`);
		expect(dashboardHealth.status).toBe(200);
		expect(await dashboardHealth.json()).toEqual({ status: "ok" });
	}, 30000);
});
