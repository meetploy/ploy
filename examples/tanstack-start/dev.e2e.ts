import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	startPloyDev,
	type PloyDevServer,
} from "../../vitest/setup/e2e-dev.js";

const appPort = 4318;
const dashboardPort = 5318;
const appBaseUrl = `http://localhost:${appPort}`;
const dashboardBaseUrl = `http://localhost:${dashboardPort}`;

describe("tanstack-start-prerender dev", () => {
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

	test("serves prerendered routes and api routes through ploy dev", async () => {
		const homeResponse = await fetch(`${appBaseUrl}/`);
		expect(homeResponse.status).toBe(200);
		expect(await homeResponse.text()).toContain(
			"Prerendered TanStack Start on Cloudflare",
		);

		const aboutResponse = await fetch(`${appBaseUrl}/about`);
		expect(aboutResponse.status).toBe(200);
		expect(await aboutResponse.text()).toContain(
			"About page rendered at build time",
		);

		const apiResponse = await fetch(`${appBaseUrl}/api/hello`);
		expect(apiResponse.status).toBe(200);
		expect(await apiResponse.json()).toEqual({
			capabilities: ["prerendered routes", "worker routes"],
			message: "hello from worker",
			pathname: "/api/hello",
		});

		const dashboardHealth = await fetch(`${dashboardBaseUrl}/health`);
		expect(dashboardHealth.status).toBe(200);
		expect(await dashboardHealth.json()).toEqual({ status: "ok" });
	}, 60000);
});
