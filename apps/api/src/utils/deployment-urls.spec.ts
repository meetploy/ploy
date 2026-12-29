import { afterEach, describe, expect, it, vi } from "vitest";

import { buildDeploymentUrls, buildProjectUrls } from "./deployment-urls.js";

vi.mock("@meetploy/db", () => ({ db: {} }));

describe("deployment urls", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("builds full project urls on the deployment domain", () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("CUSTOM_DOMAIN", "meetploy.app");

		expect(buildProjectUrls("obsidian-875", ["example.com"])).toEqual({
			production: "https://obsidian-875.meetploy.app",
			domains: ["https://example.com"],
		});
	});

	it("builds full deployment urls", () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("CUSTOM_DOMAIN", "meetploy.app");

		expect(
			buildDeploymentUrls(
				{ url: "obsidian-875--abc1234", sanitizedBranch: "main" },
				"obsidian-875",
				{
					production: true,
					domains: ["example.com"],
					protection: "previews",
				},
			),
		).toEqual({
			sha: "https://obsidian-875--abc1234.meetploy.app",
			branch: "https://obsidian-875---main.meetploy.app",
			production: "https://obsidian-875.meetploy.app",
			domains: ["https://example.com"],
			protection: "previews",
		});
	});

	it("omits the production url for preview deployments", () => {
		vi.stubEnv("NODE_ENV", "development");
		vi.stubEnv("CUSTOM_DOMAIN", "");

		expect(
			buildDeploymentUrls(
				{ url: "web--abc1234", sanitizedBranch: "feature" },
				"web",
				{ production: false, domains: [], protection: "none" },
			),
		).toEqual({
			sha: "http://web--abc1234.ploy.localtest.me",
			branch: "http://web---feature.ploy.localtest.me",
			production: null,
			domains: [],
			protection: "none",
		});
	});
});
