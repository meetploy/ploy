import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	BuildLogLevel,
	db,
	DeploymentMigrationStatus,
	DeploymentStatus,
	eq,
	inArray,
	tables,
} from "@meetploy/db";

import {
	appendDeploymentMigrationLog,
	claimDeploymentMigration,
	completeDeploymentMigration,
	renewDeploymentMigration,
	requestDeploymentMigration,
	waitForDeploymentMigration,
} from "./migration-runs.js";
import {
	compareArtifactMigrations,
	processDeploymentMigration,
} from "./migrator.js";

const { execDatabaseQueryMock, prepareDatabaseQueryMock, logs } = vi.hoisted(
	() => ({
		execDatabaseQueryMock: vi.fn(),
		prepareDatabaseQueryMock: vi.fn(),
		logs: [] as { level: string; message: string }[],
	}),
);

const IDENTITY_TOKEN_COLUMNS = [
	"access_token",
	"refresh_token",
	"token_expires_at",
	"scopes",
	"token_client_id",
].map((name) => ({ name }));
const SESSION_COLUMNS = ["transport"].map((name) => ({ name }));
const USER_COLUMNS = ["screening_exempt"].map((name) => ({ name }));

vi.mock("./db-service.js", () => ({
	execDatabaseQuery: execDatabaseQueryMock,
	prepareDatabaseQuery: prepareDatabaseQueryMock,
	waitForDatabaseReady: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./clone-credentials.js", () => ({
	resolveCloneCredentials: async () => null,
}));
vi.mock("@/utils/add-log-entry.js", () => ({
	addLogEntry: (_id: string, level: string, message: string) => {
		logs.push({ level, message });
	},
}));

const key = randomUUID().slice(0, 8);
const sha256 = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const gitEnv = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
};
function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		env: gitEnv,
		encoding: "utf8",
	}).trim();
}

let root: string;
let work: string;
let organizationId: string;
let projectId: string;
let databaseId: string;
let authDatabaseId: string;
let productionSha: string;
let featureSha: string;
const deploymentIds: string[] = [];

async function commit(files: Record<string, string>, branch: string) {
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(work, path)), { recursive: true });
		await writeFile(join(work, path), content);
	}
	git(work, "add", "-A");
	git(work, "commit", "-q", "-m", "change");
	git(work, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
	return git(work, "rev-parse", "HEAD");
}

async function createDeployment(branch: string, commitSha: string) {
	const [deployment] = await db
		.insert(tables.deployment)
		.values({
			projectId,
			commitSha,
			branch,
			status: DeploymentStatus.BUILDING,
			url: `migrator-${key}-${String(deploymentIds.length)}`,
		})
		.returning();
	deploymentIds.push(deployment.id);
	return deployment.id;
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "ploy-migrator-"));
	work = join(root, "work");
	const remote = join(root, "remote.git");
	await mkdir(work);
	git(root, "init", "-q", "--bare", remote);
	git(remote, "config", "uploadpack.allowFilter", "true");
	git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
	git(work, "init", "-q", "-b", "main");
	git(work, "remote", "add", "origin", remote);
	productionSha = await commit(
		{
			"ploy.yaml":
				"kind: dynamic\ndb:\n  DB: main\n  AUTH_DB: auth\nauth:\n  binding: AUTH_DB\n",
			"migrations/001_init.sql": "CREATE TABLE users(id INTEGER);",
		},
		"main",
	);
	featureSha = await commit(
		{ "migrations/002_drop.sql": "DROP TABLE users;" },
		"feature",
	);

	const [user] = await db
		.insert(tables.user)
		.values({ email: `migrator-${key}@example.com`, emailVerified: true })
		.returning();
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Migrator ${key}` })
		.returning();
	organizationId = organization.id;
	const [repository] = await db
		.insert(tables.repository)
		.values({
			githubId: Math.floor(Math.random() * 1_000_000_000),
			name: `migrator-${key}`,
			fullName: `test/migrator-${key}`,
			url: `https://github.com/test/migrator-${key}`,
			cloneUrl: `file://${remote}`,
			sshUrl: `git@github.com:test/migrator-${key}.git`,
			userId: user.id,
			defaultBranch: "main",
		})
		.returning();
	const [project] = await db
		.insert(tables.project)
		.values({
			name: `Migrator ${key}`,
			organizationId,
			repositoryId: repository.id,
			deploymentUrl: `migrator-${key}`,
		})
		.returning();
	projectId = project.id;
	const [database, authDatabase] = await db
		.insert(tables.database)
		.values([
			{ name: `migrator-${key}`, organizationId },
			{ name: `migrator-auth-${key}`, organizationId },
		])
		.returning();
	databaseId = database.id;
	authDatabaseId = authDatabase.id;
	await db.insert(tables.projectDatabaseBinding).values([
		{ projectId, databaseId, bindingName: "DB" },
		{ projectId, databaseId: authDatabaseId, bindingName: "AUTH_DB" },
	]);
	await db.insert(tables.projectAuthBinding).values({
		projectId,
		databaseId: authDatabaseId,
		bindingName: "AUTH_DB",
		jwtSecret: "secret",
	});
});

afterAll(async () => {
	if (deploymentIds.length > 0) {
		await db
			.delete(tables.deployment)
			.where(inArray(tables.deployment.id, deploymentIds));
	}
	if (organizationId) {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	}
	await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
	logs.length = 0;
	execDatabaseQueryMock.mockReset();
	execDatabaseQueryMock.mockResolvedValue({});
	prepareDatabaseQueryMock.mockReset();
	prepareDatabaseQueryMock.mockImplementation(
		async ({ query }: { query: string }) => ({
			results: query.includes("pragma_table_info('ploy_identities')")
				? IDENTITY_TOKEN_COLUMNS
				: query.includes("pragma_table_info('ploy_sessions')")
					? SESSION_COLUMNS
					: query.includes("pragma_table_info('ploy_users')")
						? USER_COLUMNS
						: query.includes("pragma_table_info")
							? [{ name: "filename" }, { name: "checksum" }]
							: [],
			success: true,
			meta: { duration: 0, rows_read: 0, rows_written: 0 },
		}),
	);
});

describe("deployment migration runs", () => {
	test("hands a run from builder to migrator and back", async () => {
		const deploymentId = await createDeployment("main", productionSha);
		await requestDeploymentMigration({
			deploymentId,
			applyMigrations: true,
			artifactChecksums: null,
		});

		let claimed = await claimDeploymentMigration("owner-a", 60_000);
		while (claimed && claimed.deploymentId !== deploymentId) {
			await completeDeploymentMigration(claimed.id, "owner-a", { error: null });
			claimed = await claimDeploymentMigration("owner-a", 60_000);
		}
		expect(claimed).toMatchObject({
			deploymentId,
			status: DeploymentMigrationStatus.RUNNING,
			attempts: 1,
		});
		expect(await renewDeploymentMigration(claimed!.id, "owner-b", 60_000)).toBe(
			false,
		);
		expect(await renewDeploymentMigration(claimed!.id, "owner-a", 60_000)).toBe(
			true,
		);
		expect(
			await completeDeploymentMigration(claimed!.id, "owner-b", {
				error: null,
			}),
		).toBe(false);
		expect(
			await completeDeploymentMigration(claimed!.id, "owner-a", {
				error: null,
			}),
		).toBe(true);
		await expect(
			waitForDeploymentMigration(deploymentId, {
				checkpoint: async () => undefined,
				pollIntervalMs: 10,
			}),
		).resolves.toBeUndefined();
	});

	test("relays the migrator's log lines to the builder once each, in order", async () => {
		const deploymentId = await createDeployment("main", productionSha);
		await requestDeploymentMigration({
			deploymentId,
			applyMigrations: true,
			artifactChecksums: null,
		});
		const run = await db.query.deploymentMigration.findFirst({
			where: { deploymentId: { eq: deploymentId } },
		});
		const relayed: string[] = [];
		let polls = 0;
		const lines = ["reading", "applying", "applied"];
		await waitForDeploymentMigration(deploymentId, {
			pollIntervalMs: 1,
			onLog: (line) => relayed.push(line.message),
			checkpoint: async () => {
				polls++;
				const line = lines.shift();
				if (line) {
					await appendDeploymentMigrationLog(deploymentId, {
						level: BuildLogLevel.INFO,
						message: line,
					});
				} else {
					await db
						.update(tables.deploymentMigration)
						.set({ status: DeploymentMigrationStatus.SUCCESS })
						.where(eq(tables.deploymentMigration.id, run!.id));
				}
			},
			checkpointIntervalMs: 0,
		});
		expect(polls).toBeGreaterThan(3);
		expect(relayed).toEqual(["reading", "applying", "applied"]);
	});

	test("reports failures and lets a re-request start over", async () => {
		const deploymentId = await createDeployment("main", productionSha);
		await requestDeploymentMigration({
			deploymentId,
			applyMigrations: true,
			artifactChecksums: null,
		});
		const [run] = await db
			.update(tables.deploymentMigration)
			.set({
				status: DeploymentMigrationStatus.RUNNING,
				leaseOwner: "stale",
				leaseExpiresAt: new Date(Date.now() - 1000),
			})
			.where(eq(tables.deploymentMigration.deploymentId, deploymentId))
			.returning();
		await completeDeploymentMigration(run.id, "stale", { error: "boom" });
		await expect(
			waitForDeploymentMigration(deploymentId, {
				checkpoint: async () => undefined,
				pollIntervalMs: 10,
			}),
		).rejects.toThrow("boom");

		await requestDeploymentMigration({
			deploymentId,
			applyMigrations: true,
			artifactChecksums: null,
		});
		const reset = await db.query.deploymentMigration.findFirst({
			where: { deploymentId: { eq: deploymentId } },
		});
		expect(reset).toMatchObject({
			status: DeploymentMigrationStatus.PENDING,
			error: null,
			leaseOwner: null,
		});
	});

	test("stops waiting when the checkpoint throws", async () => {
		const deploymentId = await createDeployment("main", productionSha);
		await requestDeploymentMigration({
			deploymentId,
			applyMigrations: false,
			artifactChecksums: null,
		});
		await expect(
			waitForDeploymentMigration(deploymentId, {
				checkpoint: async () => {
					throw new Error("canceled");
				},
				pollIntervalMs: 10,
			}),
		).rejects.toThrow("canceled");
	});
});

describe("processDeploymentMigration", () => {
	test("applies committed migrations from the production commit only", async () => {
		const deploymentId = await createDeployment("main", productionSha);
		await processDeploymentMigration(
			{
				id: "run",
				deploymentId,
				applyMigrations: true,
				artifactChecksums: {
					"001_init.sql": sha256("CREATE TABLE users(id INTEGER); -- edited"),
					"999_generated.sql": sha256("DELETE FROM users;"),
				},
			} as never,
			{ dbServiceUrl: "http://db.test", workDir: root },
		);

		const queries = execDatabaseQueryMock.mock.calls.map(
			(call) => call[0] as { databaseId: string; query: string },
		);
		expect(queries[0]).toMatchObject({ databaseId: authDatabaseId });
		expect(queries[0]?.query).toContain(
			"CREATE TABLE IF NOT EXISTS ploy_users",
		);
		const applied = queries.filter((q) => q.query.includes("INSERT INTO"));
		expect(applied).toHaveLength(1);
		expect(applied[0]).toMatchObject({ databaseId });
		expect(applied[0]?.query).toContain("CREATE TABLE users(id INTEGER);");
		expect(queries.some((q) => q.query.includes("DROP TABLE"))).toBe(false);
		expect(queries.some((q) => q.query.includes("DELETE FROM users"))).toBe(
			false,
		);

		expect(logs.map((log) => log.message).join("\n")).toContain(
			"not committed to the repository: 999_generated.sql",
		);
		expect(logs.map((log) => log.message).join("\n")).toContain(
			"applying the committed versions instead: 001_init.sql",
		);

		const audit = await db.query.databaseMigrationAudit.findMany({
			where: { deploymentId: { eq: deploymentId } },
		});
		expect(audit).toEqual([
			expect.objectContaining({
				projectId,
				databaseId,
				bindingName: "DB",
				commitSha: productionSha,
				filename: "001_init.sql",
				checksum: sha256("CREATE TABLE users(id INTEGER);"),
				source: "repository",
			}),
		]);
	});

	test("refuses migrations for non-production deployments", async () => {
		const deploymentId = await createDeployment("feature", featureSha);
		await expect(
			processDeploymentMigration(
				{ id: "run", deploymentId, applyMigrations: true } as never,
				{ dbServiceUrl: "http://db.test", workDir: root },
			),
		).rejects.toThrow("only run for the production branch main");
		expect(
			execDatabaseQueryMock.mock.calls.some((call) =>
				(call[0] as { query: string }).query.includes("DROP TABLE"),
			),
		).toBe(false);
	});

	test("refuses a production deployment pointing at a commit off the branch", async () => {
		const deploymentId = await createDeployment("main", featureSha);
		await expect(
			processDeploymentMigration(
				{ id: "run", deploymentId, applyMigrations: true } as never,
				{ dbServiceUrl: "http://db.test", workDir: root },
			),
		).rejects.toThrow("is not on the production branch main");
		expect(
			execDatabaseQueryMock.mock.calls.some((call) =>
				(call[0] as { query: string }).query.includes("DROP TABLE"),
			),
		).toBe(false);
	});

	test("only prepares production auth schemas when migrations are not requested", async () => {
		const deploymentId = await createDeployment("main", productionSha);
		await processDeploymentMigration(
			{ id: "run", deploymentId, applyMigrations: false } as never,
			{ dbServiceUrl: "http://db.test", workDir: root },
		);
		expect(execDatabaseQueryMock).toHaveBeenCalledTimes(1);
		expect(execDatabaseQueryMock.mock.calls[0]?.[0]).toMatchObject({
			databaseId: authDatabaseId,
		});
	});

	test("refuses auth-only preview runs without touching production schema", async () => {
		const deploymentId = await createDeployment("feature", featureSha);
		await expect(
			processDeploymentMigration(
				{ id: "run", deploymentId, applyMigrations: false } as never,
				{ dbServiceUrl: "http://db.test", workDir: root },
			),
		).rejects.toThrow(
			"previews reuse production auth without applying migrations",
		);
		expect(execDatabaseQueryMock).not.toHaveBeenCalled();
	});

	test("keeps interrupted setup unavailable and retries schema on the next production deployment", async () => {
		await db
			.update(tables.projectAuthBinding)
			.set({ schemaReady: false, allowSignups: false })
			.where(eq(tables.projectAuthBinding.projectId, projectId));
		const deploymentId = await createDeployment("main", productionSha);
		execDatabaseQueryMock.mockRejectedValueOnce(
			new Error("namespace unavailable"),
		);
		await expect(
			processDeploymentMigration(
				{ id: "run", deploymentId, applyMigrations: false } as never,
				{ dbServiceUrl: "http://db.test", workDir: root },
			),
		).rejects.toThrow("namespace unavailable");
		expect(
			await db.query.projectAuthBinding.findFirst({
				where: { projectId: { eq: projectId } },
			}),
		).toMatchObject({
			schemaReady: false,
			allowSignups: false,
			databaseId: authDatabaseId,
		});
		const redeploymentId = await createDeployment("main", productionSha);
		await processDeploymentMigration(
			{
				id: "retry",
				deploymentId: redeploymentId,
				applyMigrations: false,
			} as never,
			{ dbServiceUrl: "http://db.test", workDir: root },
		);
		expect(execDatabaseQueryMock).toHaveBeenCalledTimes(2);
		expect(
			await db.query.projectAuthBinding.findFirst({
				where: { projectId: { eq: projectId } },
			}),
		).toMatchObject({
			schemaReady: true,
			allowSignups: false,
			databaseId: authDatabaseId,
		});
	});

	test("skips canceled deployments", async () => {
		const deploymentId = await createDeployment("main", productionSha);
		await db
			.update(tables.deployment)
			.set({ status: DeploymentStatus.CANCELED })
			.where(eq(tables.deployment.id, deploymentId));
		await expect(
			processDeploymentMigration(
				{ id: "run", deploymentId, applyMigrations: true } as never,
				{ dbServiceUrl: "http://db.test", workDir: root },
			),
		).rejects.toThrow("Deployment is canceled");
		expect(execDatabaseQueryMock).not.toHaveBeenCalled();
	});
});

describe("compareArtifactMigrations", () => {
	test("separates generated and modified files", () => {
		expect(
			compareArtifactMigrations(
				{ "a.sql": "1", "b.sql": "2", "c.sql": "3" },
				{ "a.sql": "1", "b.sql": "x" },
			),
		).toEqual({ generated: ["c.sql"], modified: ["b.sql"] });
	});
});
