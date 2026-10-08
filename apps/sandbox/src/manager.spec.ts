import { afterAll, describe, expect, test, vi } from "vitest";

import { buildContainerEnv } from "./manager.js";

vi.hoisted(() => {
	vi.stubEnv("SANDBOX_PROVIDER", "boat");
	vi.stubEnv("BOAT_API_KEY", "synthetic-test-key");
	vi.stubEnv("SANDBOX_AI_URL", "");
});

vi.mock("@meetploy/db", () => ({
	db: {
		query: { project: { findFirst: () => Promise.resolve({ ai: false }) } },
	},
	tables: {},
	SandboxStatus: {},
}));

afterAll(() => vi.unstubAllEnvs());

describe("hosted sandbox launch environment", () => {
	test("keeps customer credentials out of the provider launch configuration", async () => {
		const scope = {
			organizationId: "org",
			projectId: "project",
			externalId: "sandbox",
			bindingName: "Sandbox",
		};
		const prep = await buildContainerEnv(
			scope,
			{
				envVars: {
					DATABASE_URL: "postgres://user:synthetic-secret@example.test/db",
				},
				aiUrl: "https://gateway.example.test/ai",
				aiToken: "synthetic-ai-token",
			},
			null,
		);
		expect(prep.env).toEqual({});
		expect(prep.privateEnv).toMatchObject({
			DATABASE_URL: "postgres://user:synthetic-secret@example.test/db",
			PLOY_PROJECT_ID: "project",
			OPENAI_BASE_URL: "https://gateway.example.test/ai/v1",
		});
		expect(prep.secretEnv).toMatchObject({
			PLOY_AI_TOKEN: "synthetic-ai-token",
		});
	});
});
