import { afterEach, describe, expect, it, vi } from "vitest";

import { shouldVerifyCustomDomainOnRequest } from "./deployment-resolver.js";

import type * as shared from "@meetploy/shared";

vi.mock("@meetploy/cache", () => ({
	getSWRCache: vi.fn(
		async (_key: string, factory: () => Promise<unknown>) => await factory(),
	),
	MemorySWRCache: class {
		public async get(
			_key: string,
			factory: () => Promise<unknown>,
		): Promise<unknown> {
			return await factory();
		}
	},
}));

vi.mock("@meetploy/db", () => ({
	db: { query: {} },
	DeploymentStatus: {
		SUCCESS: "success",
		PENDING: "pending",
		UPLOADING: "uploading",
	},
	DnsManagementMode: {},
	eq: vi.fn(),
	OrganizationStatus: { ACTIVE: "active" },
	RequestLogs: { FULL: "full", OFF: "off" },
	ProjectStatus: { ACTIVE: "active" },
	tables: {},
}));

vi.mock("@meetploy/logger", () => ({
	decideRequestLogs: vi.fn(),
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@meetploy/shared", async (importOriginal) => ({
	CONFIG_VERSIONS_VARIABLE: (await importOriginal<typeof shared>())
		.CONFIG_VERSIONS_VARIABLE,
	describeLoadedConfig: (await importOriginal<typeof shared>())
		.describeLoadedConfig,
	resolveWorkerCpuLimitMs: (await importOriginal<typeof shared>())
		.resolveWorkerCpuLimitMs,
	resolveWorkerJobCpuLimitsMs: (await importOriginal<typeof shared>())
		.resolveWorkerJobCpuLimitsMs,
	usageLimitsEnforced: (await importOriginal<typeof shared>())
		.usageLimitsEnforced,
	domainAndParents: (await importOriginal<typeof shared>()).domainAndParents,
	isPlatformHostname: (await importOriginal<typeof shared>())
		.isPlatformHostname,
	constructPloyUrls: () => ({
		url: "https://app.example.com",
		shaUrl: "https://sha.example.com",
		branchUrl: "https://branch.example.com",
		liveUrl: "https://live.example.com",
		branch: "main",
		commit: "abc123",
	}),
	MemorySWRCache: class {
		public async get(
			_key: string,
			factory: () => Promise<unknown>,
		): Promise<unknown> {
			return await factory();
		}
	},
	substituteEnvVars: (vars: Record<string, string>) => vars,
}));

const {
	buildEnvVars,
	applySkewPin,
	resolveDeployment,
	resolvePreflightDeployment,
	resolveRuntimeDeployment,
} = await import("./deployment-resolver.js");
const { db } = await import("@meetploy/db");

const project = {
	deploymentUrl: "https://app.example.com",
};
const deployment = {
	id: "dep_1",
	commitSha: "abc123",
	branch: "main",
	skewProtection: true,
};

describe("buildEnvVars", () => {
	const originalEnv = process.env;

	afterEach(() => {
		process.env = originalEnv;
	});

	it("exposes every project settings env var", () => {
		const result = buildEnvVars(
			{ USER_SECRET: "user-value", OTHER: "other-value" },
			project,
			deployment,
		);

		expect(result.USER_SECRET).toBe("user-value");
		expect(result.OTHER).toBe("other-value");
	});

	it("never leaks the platform's own process.env", () => {
		process.env = {
			...originalEnv,
			DATABASE_URL: "postgres://platform-secret",
			STRIPE_SECRET_KEY: "sk_live_should_never_leak",
		};

		const result = buildEnvVars({}, project, deployment);

		expect(result).not.toHaveProperty("DATABASE_URL");
		expect(result).not.toHaveProperty("STRIPE_SECRET_KEY");
		expect(Object.values(result)).not.toContain("postgres://platform-secret");
		expect(Object.values(result)).not.toContain("sk_live_should_never_leak");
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

describe("production auth isolation", () => {
	const authBinding = {
		bindingName: "AUTH",
		databaseId: "production-auth-db",
	};
	const authDatabaseBindings = [
		{ bindingName: "AUTH_DB", databaseId: "production-auth-db" },
		{ bindingName: "ALTERNATE_NAME", databaseId: "production-auth-db" },
	];
	const applicationDatabase = {
		bindingName: "APP_DB",
		databaseId: "application-db",
	};

	function mockAuthDeployment(
		branch: string | undefined,
		defaultBranch: string | undefined,
		options: {
			auth?: boolean;
			onlyAuthDatabases?: boolean;
			schemaReady?: boolean;
			sourceVerified?: boolean;
			previewsEnabled?: boolean;
		} = {},
	) {
		const deploymentFindFirst = vi
			.fn()
			.mockResolvedValueOnce({
				id: "deployment",
				project: {
					id: "project",
					kind: "dynamic",
					organizationId: "org",
					deploymentUrl: "production.example.com",
					status: "active",
					ai: false,
					logLevel: null,
					organization: { status: "active" },
				},
			})
			.mockResolvedValueOnce({
				id: "deployment",
				branch,
				sourceVerified: options.sourceVerified ?? false,
			});
		const projectFindFirst = vi.fn().mockResolvedValue({
			id: "project",
			repository: defaultBranch ? { defaultBranch } : null,
			authBinding:
				options.auth === false
					? null
					: {
							...authBinding,
							schemaReady: options.schemaReady ?? true,
							previewsEnabled: options.previewsEnabled ?? true,
						},
			databaseBindings: [
				...authDatabaseBindings,
				...(options.onlyAuthDatabases ? [] : [applicationDatabase]),
			],
		});
		(
			db as unknown as {
				query: {
					deployment: { findFirst: typeof deploymentFindFirst };
					project: { findFirst: typeof projectFindFirst };
				};
			}
		).query = {
			deployment: { findFirst: deploymentFindFirst },
			project: { findFirst: projectFindFirst },
		};
		return { projectFindFirst };
	}

	it.each([
		["feature", "main"],
		["main", "release"],
		["feature", undefined],
		[undefined, "main"],
	])(
		"omits production auth and every database alias for branch %s (default %s)",
		async (branch, defaultBranch) => {
			mockAuthDeployment(branch, defaultBranch);

			const result = await resolveRuntimeDeployment("project", "deployment");

			expect(result.authBinding).toBeUndefined();
			expect(result.databaseBindings).toEqual([applicationDatabase]);
		},
	);

	it("omits databaseBindings when all preview databases belong to production auth", async () => {
		mockAuthDeployment("feature", "main", { onlyAuthDatabases: true });

		const result = await resolveRuntimeDeployment("project", "deployment");

		expect(result.authBinding).toBeUndefined();
		expect(result.databaseBindings).toBeUndefined();
	});

	it.each(["main", "release"])(
		"preserves auth and all database bindings on the actual default branch %s",
		async (defaultBranch) => {
			const { projectFindFirst } = mockAuthDeployment(
				defaultBranch,
				defaultBranch,
			);

			const result = await resolveRuntimeDeployment("project", "deployment");

			expect(result.authBinding).toEqual(authBinding);
			expect(result.databaseBindings).toEqual([
				...authDatabaseBindings,
				applicationDatabase,
			]);
			expect(projectFindFirst.mock.calls[0]?.[0]).toMatchObject({
				with: {
					repository: { columns: { defaultBranch: true } },
					authBinding: {
						columns: {
							bindingName: true,
							databaseId: true,
							schemaReady: true,
							previewsEnabled: true,
						},
					},
				},
			});
		},
	);

	it("preserves auth and all database bindings on a verified preview with previews enabled", async () => {
		mockAuthDeployment("feature", "main", {
			sourceVerified: true,
			previewsEnabled: true,
		});

		const result = await resolveRuntimeDeployment("project", "deployment");

		expect(result.authBinding).toEqual(authBinding);
		expect(result.databaseBindings).toEqual([
			...authDatabaseBindings,
			applicationDatabase,
		]);
	});

	it.each([
		{ sourceVerified: true, previewsEnabled: false },
		{ sourceVerified: false, previewsEnabled: true },
		{ sourceVerified: true, previewsEnabled: true, schemaReady: false },
	])(
		"omits production auth and every database alias on a preview with %o",
		async (options) => {
			mockAuthDeployment("feature", "main", options);

			const result = await resolveRuntimeDeployment("project", "deployment");

			expect(result.authBinding).toBeUndefined();
			expect(result.databaseBindings).toEqual([applicationDatabase]);
		},
	);

	it.each(["main", "feature"])(
		"omits pending auth and every database alias on branch %s",
		async (branch) => {
			mockAuthDeployment(branch, "main", { schemaReady: false });

			const result = await resolveRuntimeDeployment("project", "deployment");

			expect(result.authBinding).toBeUndefined();
			expect(result.databaseBindings).toEqual([applicationDatabase]);
		},
	);

	it("preserves preview databases when the project has no auth binding", async () => {
		mockAuthDeployment("feature", "main", { auth: false });

		const result = await resolveRuntimeDeployment("project", "deployment");

		expect(result.authBinding).toBeUndefined();
		expect(result.databaseBindings).toEqual([
			...authDatabaseBindings,
			applicationDatabase,
		]);
	});
});

describe("resolveRuntimeDeployment", () => {
	it("resolves an old preview deployment without browser skew constraints", async () => {
		const deploymentFindFirst = vi
			.fn()
			.mockResolvedValueOnce({
				id: "preview-deployment",
				project: {
					id: "preview-project",
					kind: "dynamic",
					organizationId: "org",
					deploymentUrl: "canonical.example.com",
					status: "active",
					ai: false,
					logLevel: "info",
					organization: { status: "active" },
				},
			})
			.mockResolvedValueOnce({
				id: "preview-deployment",
				commitSha: "abc123",
				branch: "feature",
				skewProtection: true,
			});
		const projectFindFirst = vi.fn().mockResolvedValue(undefined);
		(
			db as unknown as {
				query: {
					deployment: { findFirst: typeof deploymentFindFirst };
					project: { findFirst: typeof projectFindFirst };
				};
			}
		).query = {
			deployment: { findFirst: deploymentFindFirst },
			project: { findFirst: projectFindFirst },
		};

		const result = await resolveRuntimeDeployment(
			"preview-project",
			"preview-deployment",
		);

		expect(result).toMatchObject({
			projectId: "preview-project",
			deploymentId: "preview-deployment",
			organizationId: "org",
			cpuLimitMs: 1_000,
		});
		expect(deploymentFindFirst.mock.calls[0]?.[0]).toMatchObject({
			where: {
				id: { eq: "preview-deployment" },
				projectId: { eq: "preview-project" },
				status: { eq: "success" },
			},
		});
	});

	it("limits CPU time by the organization's plan", async () => {
		const deploymentFindFirst = vi
			.fn()
			.mockResolvedValueOnce({
				id: "deployment",
				project: {
					id: "project",
					kind: "dynamic",
					organizationId: "org",
					deploymentUrl: "app.example.com",
					status: "active",
					ai: false,
					logLevel: null,
					organization: { status: "active" },
				},
			})
			.mockResolvedValueOnce({ id: "deployment" });
		const projectFindFirst = vi
			.fn()
			.mockResolvedValue({ id: "project", organization: { plan: "pro" } });
		(
			db as unknown as {
				query: {
					deployment: { findFirst: typeof deploymentFindFirst };
					project: { findFirst: typeof projectFindFirst };
				};
			}
		).query = {
			deployment: { findFirst: deploymentFindFirst },
			project: { findFirst: projectFindFirst },
		};

		const result = await resolveRuntimeDeployment("project", "deployment");

		expect(result.cpuLimitMs).toBe(30_000);
		expect(result.jobCpuLimitsMs).toEqual({
			cron: 300_000,
			queue: 30_000,
			timer: 30_000,
			workflow: 300_000,
			email: 30_000,
		});
		expect(projectFindFirst.mock.calls[0]?.[0]).toMatchObject({
			with: { organization: { columns: { plan: true } } },
		});
	});

	it("flags an organization over its allowance when limits are enforced", async () => {
		const deploymentFindFirst = vi
			.fn()
			.mockResolvedValueOnce({
				id: "deployment",
				project: {
					id: "project",
					kind: "dynamic",
					organizationId: "org",
					deploymentUrl: "app.example.com",
					status: "active",
					ai: false,
					logLevel: null,
					organization: { status: "active" },
				},
			})
			.mockResolvedValueOnce({ id: "deployment" });
		const projectFindFirst = vi.fn().mockResolvedValue({
			id: "project",
			organization: { plan: "free", usageLimitedAt: new Date() },
		});
		(
			db as unknown as {
				query: {
					deployment: { findFirst: typeof deploymentFindFirst };
					project: { findFirst: typeof projectFindFirst };
				};
			}
		).query = {
			deployment: { findFirst: deploymentFindFirst },
			project: { findFirst: projectFindFirst },
		};

		vi.stubEnv("USAGE_LIMITS", "enforce");
		const result = await resolveRuntimeDeployment("project", "deployment");
		vi.unstubAllEnvs();

		expect(result.usageLimited).toBe(true);
	});

	it.each([
		["project", { status: "deleted", organization: { status: "active" } }],
		["organization", { status: "active", organization: { status: "deleted" } }],
	])("refuses a deployment of a deleted %s", async (_label, statuses) => {
		const deploymentFindFirst = vi.fn().mockResolvedValue({
			id: "dep",
			project: {
				id: "proj",
				kind: "dynamic",
				organizationId: "org",
				deploymentUrl: "app.example.com",
				ai: false,
				logLevel: "info",
				...statuses,
			},
		});
		(
			db as unknown as {
				query: { deployment: { findFirst: typeof deploymentFindFirst } };
			}
		).query = { deployment: { findFirst: deploymentFindFirst } };

		await expect(resolveRuntimeDeployment("proj", "dep")).rejects.toMatchObject(
			{ status: 404 },
		);
	});

	it("resolves the source host through the shared target cache", async () => {
		const { getSWRCache } = await import("@meetploy/cache");
		const getSWRCacheMock = vi.mocked(getSWRCache);
		getSWRCacheMock.mockClear();
		(
			db as unknown as {
				query: Record<
					string,
					{
						findFirst: ReturnType<typeof vi.fn>;
						findMany?: ReturnType<typeof vi.fn>;
					}
				>;
			}
		).query = {
			deployment: {
				findFirst: vi.fn().mockResolvedValue({
					id: "dep",
					project: {
						id: "proj",
						kind: "dynamic",
						organizationId: "org",
						deploymentUrl: "app",
						status: "active",
						ai: false,
						logLevel: "info",
						organization: { status: "active" },
					},
				}),
			},
			organizationDomain: {
				findFirst: vi.fn().mockResolvedValue(undefined),
				findMany: vi.fn().mockResolvedValue([]),
			},
			customDomain: { findFirst: vi.fn().mockResolvedValue(undefined) },
			project: { findFirst: vi.fn().mockResolvedValue(undefined) },
		};

		const result = await resolveRuntimeDeployment(
			"proj",
			"dep",
			"Unknown.Example.com",
		);

		expect(result).toMatchObject({ projectId: "proj", deploymentId: "dep" });
		expect(getSWRCacheMock.mock.calls.map((call) => call[0])).toEqual([
			"deployment-resolver-runtime-project:proj:dep",
			"deployment-resolver-target:unknown.example.com",
			"deployment-resolver:runtime:proj:dep:unknown",
		]);
	});

	it("refuses a source host that now serves another project", async () => {
		(
			db as unknown as {
				query: Record<
					string,
					{
						findFirst: ReturnType<typeof vi.fn>;
						findMany?: ReturnType<typeof vi.fn>;
					}
				>;
			}
		).query = {
			deployment: {
				findFirst: vi.fn().mockResolvedValue({
					id: "dep",
					project: {
						id: "proj",
						kind: "dynamic",
						organizationId: "org",
						deploymentUrl: "app",
						status: "active",
						ai: false,
						logLevel: "info",
						organization: { status: "active" },
					},
				}),
			},
			organizationDomain: {
				findFirst: vi.fn().mockResolvedValue(undefined),
				findMany: vi.fn().mockResolvedValue([]),
			},
			customDomain: { findFirst: vi.fn().mockResolvedValue(undefined) },
			project: {
				findFirst: vi.fn().mockResolvedValue({
					id: "other-project",
					deploymentUrl: "taken",
					latestDeploymentId: "other-dep",
				}),
			},
		};

		await expect(
			resolveRuntimeDeployment("proj", "dep", "taken"),
		).rejects.toMatchObject({ status: 404 });
	});
});

describe("resolveDeployment", () => {
	it("refuses a host whose project or organization was deleted", async () => {
		const projectFindFirst = vi
			.fn()
			// Host lookup still finds the soft-deleted row...
			.mockResolvedValueOnce({
				id: "proj",
				organizationId: "org",
				deploymentUrl: "app",
				repositoryId: null,
				latestDeploymentId: "dep",
			})
			// ...but the active-scope check does not.
			.mockResolvedValueOnce(undefined);
		(
			db as unknown as {
				query: Record<
					string,
					{
						findFirst: ReturnType<typeof vi.fn>;
						findMany?: ReturnType<typeof vi.fn>;
					}
				>;
			}
		).query = {
			organizationDomain: {
				findFirst: vi.fn().mockResolvedValue(undefined),
				findMany: vi.fn().mockResolvedValue([]),
			},
			customDomain: { findFirst: vi.fn().mockResolvedValue(undefined) },
			project: { findFirst: projectFindFirst },
		};

		await expect(resolveDeployment("app.example.com")).rejects.toMatchObject({
			status: 404,
		});
		expect(projectFindFirst.mock.calls[1]?.[0]).toMatchObject({
			where: {
				id: { eq: "proj" },
				status: "active",
				organization: { status: "active" },
			},
		});
	});

	it("caches an unknown host as a not-found target instead of throwing", async () => {
		const { getSWRCache } = await import("@meetploy/cache");
		const projectFindFirst = vi.fn().mockResolvedValue(undefined);
		(
			db as unknown as {
				query: Record<
					string,
					{
						findFirst: ReturnType<typeof vi.fn>;
						findMany?: ReturnType<typeof vi.fn>;
					}
				>;
			}
		).query = {
			organizationDomain: {
				findFirst: vi.fn().mockResolvedValue(undefined),
				findMany: vi.fn().mockResolvedValue([]),
			},
			customDomain: { findFirst: vi.fn().mockResolvedValue(undefined) },
			project: { findFirst: projectFindFirst },
		};
		const getSWRCacheMock = vi.mocked(getSWRCache);
		getSWRCacheMock.mockClear();

		await expect(
			resolveDeployment("unknown.example.com"),
		).rejects.toMatchObject({ status: 404, message: "Project not found" });

		const factory = getSWRCacheMock.mock.calls[0]?.[1];
		await expect(factory?.()).resolves.toEqual({
			inactive: true,
			message: "Project not found",
		});
	});
});

describe("service bindings", () => {
	function mockProjectWithServiceBindings(
		serviceBindings: unknown[],
		branchDeploymentId?: string,
	) {
		const deploymentFindFirst = vi
			.fn()
			.mockResolvedValueOnce({
				id: "deployment",
				project: {
					id: "project",
					kind: "dynamic",
					organizationId: "org",
					deploymentUrl: "app.example.com",
					status: "active",
					ai: false,
					logLevel: null,
					organization: { status: "active" },
				},
			})
			.mockResolvedValueOnce({ id: "deployment" })
			.mockResolvedValueOnce(
				branchDeploymentId ? { id: branchDeploymentId } : undefined,
			);
		const projectFindFirst = vi.fn().mockResolvedValue({
			id: "project",
			organization: { plan: "pro" },
			serviceBindings,
		});
		(
			db as unknown as {
				query: {
					deployment: { findFirst: typeof deploymentFindFirst };
					project: { findFirst: typeof projectFindFirst };
				};
			}
		).query = {
			deployment: { findFirst: deploymentFindFirst },
			project: { findFirst: projectFindFirst },
		};
		return { deploymentFindFirst, projectFindFirst };
	}

	const activeTarget = {
		id: "api-project",
		organizationId: "org",
		status: "active",
		deploymentUrl: "api.example.com",
		repositoryId: null,
		latestDeploymentId: "api-deployment",
	};

	it("resolves a binding to the target's production deployment", async () => {
		mockProjectWithServiceBindings([
			{
				bindingName: "API",
				targetProjectId: "api-project",
				targetBranch: null,
				targetProject: activeTarget,
			},
		]);

		const result = await resolveRuntimeDeployment("project", "deployment");

		expect(result.serviceBindings).toEqual([
			{
				bindingName: "API",
				targetProjectId: "api-project",
				targetDeploymentId: "api-deployment",
				targetHost: "api.example.com",
			},
		]);
	});

	it("resolves a branch-pinned binding to that branch's deployment", async () => {
		const { deploymentFindFirst } = mockProjectWithServiceBindings(
			[
				{
					bindingName: "API",
					targetProjectId: "api-project",
					targetBranch: "main",
					targetProject: activeTarget,
				},
			],
			"api-main-deployment",
		);

		const result = await resolveRuntimeDeployment("project", "deployment");

		expect(result.serviceBindings?.[0]?.targetDeploymentId).toBe(
			"api-main-deployment",
		);
		expect(deploymentFindFirst.mock.calls[2]?.[0]).toMatchObject({
			where: {
				projectId: { eq: "api-project" },
				branch: { eq: "main" },
				status: { eq: "success" },
			},
		});
	});

	it.each([
		["another organization", { ...activeTarget, organizationId: "other-org" }],
		["an inactive project", { ...activeTarget, status: "deleted" }],
		["a deleted project", null],
		[
			"a project without a deployment",
			{ ...activeTarget, latestDeploymentId: null },
		],
	])("drops a binding targeting %s", async (_label, targetProject) => {
		mockProjectWithServiceBindings([
			{
				bindingName: "API",
				targetProjectId: "api-project",
				targetBranch: null,
				targetProject,
			},
		]);

		const result = await resolveRuntimeDeployment("project", "deployment");

		expect(result.serviceBindings).toBeUndefined();
		expect(result.unavailableServiceBindings).toEqual(["API"]);
	});
});
function registerRequestVerificationPolicyTests() {
	describe("custom domain request verification policy", () => {
		it.each([
			{ env: {}, allowed: true },
			{ env: { CUSTOM_DOMAIN_VERIFY_ON_REQUEST: "false" }, allowed: false },
			{ env: { EDGE_TLS_ENABLED: "true" }, allowed: false },
			{
				env: {
					EDGE_TLS_ENABLED: "true",
					CUSTOM_DOMAIN_VERIFY_ON_REQUEST: "true",
				},
				allowed: false,
			},
			{
				env: {
					EDGE_TLS_ENABLED: "true",
					CUSTOM_DOMAIN_VERIFY_ON_REQUEST: "false",
				},
				allowed: false,
			},
			{
				env: {
					EDGE_TLS_ENABLED: "false",
					CUSTOM_DOMAIN_VERIFY_ON_REQUEST: "true",
				},
				allowed: true,
			},
		])(
			"does not admit fallback-certificate requests in Gateway mode: %o",
			({ env, allowed }) => {
				expect(shouldVerifyCustomDomainOnRequest(env)).toBe(allowed);
			},
		);
	});
}
registerRequestVerificationPolicyTests();

describe("resolvePreflightDeployment", () => {
	function mockDeployment(found: unknown) {
		const deploymentFindFirst = vi
			.fn()
			.mockResolvedValueOnce(found)
			.mockResolvedValueOnce({
				id: "deployment",
				commitSha: "abc123",
				branch: "main",
				skewProtection: true,
			});
		const projectFindFirst = vi.fn().mockResolvedValue({
			id: "project",
			organization: { plan: "pro" },
			environmentVariables: [{ key: "API_URL", value: "https://api" }],
		});
		(
			db as unknown as {
				query: {
					deployment: { findFirst: typeof deploymentFindFirst };
					project: { findFirst: typeof projectFindFirst };
				};
			}
		).query = {
			deployment: { findFirst: deploymentFindFirst },
			project: { findFirst: projectFindFirst },
		};
		return deploymentFindFirst;
	}

	it("resolves a deployment that is still uploading, with its env and limits", async () => {
		const deploymentFindFirst = mockDeployment({
			id: "deployment",
			project: {
				id: "project",
				kind: "dynamic",
				organizationId: "org",
				deploymentUrl: "app",
				status: "active",
				ai: false,
				logLevel: null,
				organization: { status: "active" },
			},
		});

		const result = await resolvePreflightDeployment("project", "deployment");

		expect(deploymentFindFirst.mock.calls[0]?.[0]).toMatchObject({
			where: {
				id: { eq: "deployment" },
				projectId: { eq: "project" },
				status: { eq: "uploading" },
			},
		});
		expect(result).toMatchObject({
			projectId: "project",
			deploymentId: "deployment",
			projectKind: "dynamic",
			organizationId: "org",
			cpuLimitMs: 30_000,
			environmentVariables: {
				API_URL: "https://api",
				PLOY_DEPLOYMENT_ID: "deployment",
			},
		});
	});

	it.each([
		["no uploading deployment", undefined],
		[
			"an inactive project",
			{
				id: "deployment",
				project: {
					id: "project",
					status: "deleted",
					organization: { status: "active" },
				},
			},
		],
	])("returns null for %s", async (_name, found) => {
		mockDeployment(found);

		await expect(
			resolvePreflightDeployment("project", "deployment"),
		).resolves.toBeNull();
	});
});
