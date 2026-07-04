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
	DeploymentStatus: { SUCCESS: "success", PENDING: "pending" },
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

const { buildEnvVars, applySkewPin } = await import("./deployment-resolver.js");
const { db } = await import("@meetploy/db");

const project = {
	deploymentUrl: "https://app.example.com",
	ployYamlEnv: null as Record<string, string> | null,
};
const deployment = {
	id: "dep_1",
	commitSha: "abc123",
	branch: "main",
	skewProtection: true,
};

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

	it("exposes the deployment id and skew flag at runtime", () => {
		const result = buildEnvVars({}, project, deployment);
		expect(result.PLOY_DEPLOYMENT_ID).toBe("dep_1");
		expect(result.PLOY_SKEW_PROTECTION).toBe("1");
	});

	it("omits the skew flag when skew protection is disabled", () => {
		const result = buildEnvVars({}, project, {
			...deployment,
			skewProtection: false,
		});
		expect(result.PLOY_DEPLOYMENT_ID).toBe("dep_1");
		expect(result).not.toHaveProperty("PLOY_SKEW_PROTECTION");
	});
});

describe("applySkewPin", () => {
	const findFirst = vi.fn();
	(
		db as unknown as {
			query: { deployment: { findFirst: typeof findFirst } };
		}
	).query.deployment = { findFirst };

	const target = {
		project: {
			id: "proj_1",
			kind: "dynamic" as const,
			organizationId: "org_1",
			deploymentUrl: "app.example.com",
			ployYamlEnv: null,
			ai: null,
			logLevel: null,
		},
		deploymentId: "dep_latest",
		logContext: {},
	};

	// applySkewPin queries the DB twice: first the resolved (target) deployment
	// to learn its branch + skew flag, then the pinned deployment.
	const skewProtectedTarget = {
		skewProtection: true,
		sanitizedBranch: "main",
	};

	afterEach(() => {
		findFirst.mockReset();
	});

	it("returns the target unchanged when no pin is supplied", async () => {
		const result = await applySkewPin(target, undefined);
		expect(result.deploymentId).toBe("dep_latest");
		expect(findFirst).not.toHaveBeenCalled();
	});

	it("is a no-op when the pin equals the latest deployment", async () => {
		const result = await applySkewPin(target, "dep_latest");
		expect(result.deploymentId).toBe("dep_latest");
		expect(findFirst).not.toHaveBeenCalled();
	});

	it("ignores the pin on an immutable (SHA URL) target", async () => {
		const result = await applySkewPin(
			{ ...target, immutable: true },
			"dep_old",
		);
		expect(result.deploymentId).toBe("dep_latest");
		expect(findFirst).not.toHaveBeenCalled();
	});

	it("ignores the pin when the resolved deployment opted out", async () => {
		findFirst.mockResolvedValueOnce({
			skewProtection: false,
			sanitizedBranch: "main",
		});
		const result = await applySkewPin(target, "dep_old");
		expect(result.deploymentId).toBe("dep_latest");
		expect(findFirst).toHaveBeenCalledTimes(1);
	});

	it("overrides the deployment id for a valid recent pin", async () => {
		findFirst.mockResolvedValueOnce(skewProtectedTarget).mockResolvedValueOnce({
			id: "dep_old",
			projectId: "proj_1",
			status: "success",
			skewProtection: true,
			sanitizedBranch: "main",
			createdAt: new Date(),
		});
		const result = await applySkewPin(target, "dep_old");
		expect(result.deploymentId).toBe("dep_old");
	});

	it("throws 404 when the pinned deployment is not found (unknown, wrong project/branch, not successful, or opted out)", async () => {
		findFirst
			.mockResolvedValueOnce(skewProtectedTarget)
			.mockResolvedValueOnce(undefined);
		await expect(applySkewPin(target, "dep_missing")).rejects.toMatchObject({
			status: 404,
		});
	});

	it("throws 404 when the pinned deployment is older than the max age", async () => {
		findFirst.mockResolvedValueOnce(skewProtectedTarget).mockResolvedValueOnce({
			id: "dep_ancient",
			projectId: "proj_1",
			status: "success",
			skewProtection: true,
			sanitizedBranch: "main",
			createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
		});
		await expect(applySkewPin(target, "dep_ancient")).rejects.toMatchObject({
			status: 404,
		});
	});
});
