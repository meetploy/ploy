import { describe, expect, test } from "vitest";

import {
	inferCloudflareViteMain,
	getWranglerConfigFromPloy,
	validatePloyConfig,
	type PloyConfig,
} from "./ploy-config.js";

describe("Cloudflare wrangler config", () => {
	test("builds wrangler config from native ploy settings", () => {
		const config: PloyConfig = {
			kind: "dynamic",
			compatibility_date: "2026-03-17",
			compatibility_flags: ["nodejs_compat"],
			db: {
				DB: "default",
			},
		};

		expect(
			getWranglerConfigFromPloy(config, {
				name: "tanstack-start-prerender",
				projectDir: "/tmp/project",
				main: "@tanstack/react-start/server-entry",
			}),
		).toEqual({
			name: "tanstack-start-prerender",
			main: "@tanstack/react-start/server-entry",
			compatibility_date: "2026-03-17",
			compatibility_flags: ["nodejs_compat"],
			d1_databases: [
				{
					binding: "DB",
					database_name: "default",
				},
			],
		});
	});

	test("validates asset config", () => {
		expect(() =>
			validatePloyConfig({
				kind: "dynamic",
				assets: {
					binding: "ASSETS",
					not_found_handling: "single-page-application",
					run_worker_first: ["/api/*", "!/api/docs/*"],
				},
			}),
		).not.toThrow();
	});

	test("rejects invalid asset binding names", () => {
		expect(() =>
			validatePloyConfig({
				kind: "dynamic",
				assets: {
					binding: "assets",
				},
			}),
		).toThrow("Invalid asset binding name");
	});

	test("infers TanStack Start cloudflare main from dependencies", () => {
		expect(
			inferCloudflareViteMain(
				"/Users/steebchen/projects/ploy/ploy/examples/tanstack-start-prerender",
			),
		).toBe("@tanstack/react-start/server-entry");
	});
});
