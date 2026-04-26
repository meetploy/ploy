import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@meetploy/cache", () => ({
	getSWRCache: vi.fn(),
	MemorySWRCache: class {
		get() {
			return undefined;
		}
	},
}));

vi.mock("@meetploy/db", () => ({
	db: { query: {} },
	DeploymentStatus: {},
	DnsManagementMode: {},
	eq: vi.fn(),
	tables: {},
}));

vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@meetploy/shared", async () => ({
	constructPloyUrls: () => ({
		url: "https://app.example.com",
		shaUrl: "https://sha.example.com",
		branchUrl: "https://branch.example.com",
		liveUrl: "https://live.example.com",
		branch: "main",
		commit: "abc123",
	}),
	MemorySWRCache: class {},
	substituteEnvVars: (vars: Record<string, string>) => vars,
}));

const { buildEnvVars } = await import("./deployment-resolver.js");

const project = {
	deploymentUrl: "https://app.example.com",
	ployYamlEnv: null as Record<string, string> | null,
};
const deployment = { commitSha: "abc123", branch: "main" };

describe("buildEnvVars $VAR resolution", () => {
	const originalEnv = process.env;

	afterEach(() => {
		process.env = originalEnv;
	});

	it("does NOT resolve $VAR references from the platform's process.env", () => {
		process.env = {
			...originalEnv,
			DATABASE_URL: "postgres://platform-secret",
			STRIPE_SECRET_KEY: "sk_live_should_never_leak",
		};

		const result = buildEnvVars(
			{},
			{
				...project,
				ployYamlEnv: {
					LEAK_DB: "$DATABASE_URL",
					LEAK_STRIPE: "$STRIPE_SECRET_KEY",
				},
			},
			deployment,
		);

		expect(result).not.toHaveProperty("LEAK_DB");
		expect(result).not.toHaveProperty("LEAK_STRIPE");
		expect(Object.values(result)).not.toContain("postgres://platform-secret");
		expect(Object.values(result)).not.toContain("sk_live_should_never_leak");
	});

	it("resolves $VAR references against the project's own settings env vars", () => {
		const result = buildEnvVars(
			{ USER_SECRET: "user-value" },
			{
				...project,
				ployYamlEnv: { MY_KEY: "$USER_SECRET" },
			},
			deployment,
		);

		expect(result.MY_KEY).toBe("user-value");
	});

	it("omits unresolved $VAR references entirely", () => {
		const result = buildEnvVars(
			{},
			{
				...project,
				ployYamlEnv: { MISSING: "$NOT_SET" },
			},
			deployment,
		);

		expect(result).not.toHaveProperty("MISSING");
	});

	it("keeps hardcoded ploy.yaml values as-is", () => {
		const result = buildEnvVars(
			{},
			{
				...project,
				ployYamlEnv: { HARDCODED: "literal-value" },
			},
			deployment,
		);

		expect(result.HARDCODED).toBe("literal-value");
	});

	it("lets project settings override ploy.yaml entries", () => {
		const result = buildEnvVars(
			{ KEY: "from-settings" },
			{
				...project,
				ployYamlEnv: { KEY: "from-yaml" },
			},
			deployment,
		);

		expect(result.KEY).toBe("from-settings");
	});
});
