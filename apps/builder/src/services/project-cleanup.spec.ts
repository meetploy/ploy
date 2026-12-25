import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	closeDatabase,
	db,
	DeploymentStatus,
	eq,
	OrganizationStatus,
	ProjectStatus,
	SandboxStatus,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import {
	cleanupDeletedProjects,
	cleanupRetryDelayMs,
	stopProjectCleanup,
} from "./project-cleanup.js";

import type { AddressInfo } from "node:net";

// The cleanup works on every deleted project it finds.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

/** Projects whose storage never answers, and how often each was listed. */
const hanging = new Set<string>();
const refusing = new Set<string>();
const files = new Map<string, string[]>();
const listed: string[] = [];

const storage = createServer((request, response) => {
	const url = new URL(request.url ?? "/", "http://storage");
	const chunks: Buffer[] = [];
	request.on("data", (chunk: Buffer) => chunks.push(chunk));
	request.on("end", () => {
		response.setHeader("content-type", "application/xml");
		if (request.method === "GET") {
			const projectId = url.searchParams.get("prefix")?.split("/")[1] ?? "";
			listed.push(projectId);
			if (hanging.has(projectId)) {
				return;
			}
			const contents = (files.get(projectId) ?? [])
				.map((key) => `<Contents><Key>${key}</Key></Contents>`)
				.join("");
			response.end(
				`<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
			);
			return;
		}
		const keys = [
			...Buffer.concat(chunks)
				.toString()
				.matchAll(/<Key>([^<]+)<\/Key>/g),
		].map((match) => match[1]);
		const results: string[] = [];
		for (const key of keys) {
			const projectId = key.split("/")[1];
			if (refusing.has(projectId)) {
				results.push(
					`<Error><Key>${key}</Key><Code>AccessDenied</Code></Error>`,
				);
				continue;
			}
			files.set(
				projectId,
				(files.get(projectId) ?? []).filter((file) => file !== key),
			);
			results.push(`<Deleted><Key>${key}</Key></Deleted>`);
		}
		response.end(`<DeleteResult>${results.join("")}</DeleteResult>`);
	});
});

beforeAll(async () => {
	await new Promise<void>((resolve) => {
		storage.listen(0, "127.0.0.1", resolve);
	});
	const { port } = storage.address() as AddressInfo;
	vi.stubEnv("S3_ENDPOINT", `http://127.0.0.1:${port}`);
	vi.stubEnv("S3_BUCKET", "spec");
	vi.stubEnv("S3_ACCESS_KEY_ID", "spec");
	vi.stubEnv("S3_SECRET_ACCESS_KEY", "spec");
});

afterAll(async () => {
	vi.unstubAllEnvs();
	storage.closeAllConnections();
	storage.close();
	await closeDatabase();
	await database.drop();
});

describe("cleanup of deleted projects", () => {
	let organizationId: string;
	const warn = vi.spyOn(logger, "warn");
	const error = vi.spyOn(logger, "error");

	beforeEach(async () => {
		warn.mockClear();
		error.mockClear();
		listed.length = 0;
		organizationId = randomUUID();
		await db
			.insert(tables.organization)
			.values({ id: organizationId, name: "Project cleanup" });
	});

	afterEach(async () => {
		await stopProjectCleanup();
		hanging.clear();
		refusing.clear();
		await db.execute(
			sql`TRUNCATE ${tables.organization}, ${tables.sandboxRecipeLeftover}, ${tables.lock} CASCADE`,
		);
	});

	async function createProject(status = ProjectStatus.DELETED) {
		const id = randomUUID();
		await db.insert(tables.project).values({
			id,
			organizationId,
			name: "Project cleanup",
			deploymentUrl: id,
			status,
		});
		files.set(id, [`sites/${id}/index.html`]);
		return id;
	}

	async function createOperation(
		projectId: string,
		overrides: Partial<typeof tables.sandboxRecipeOperation.$inferInsert> = {},
	) {
		const id = randomUUID();
		await db.insert(tables.sandboxRecipeOperation).values({
			id,
			organizationId,
			projectId,
			idempotencyKey: id,
			recipeHash: "sha256:fixture",
			sourceDigest: "sha256:fixture",
			recipe: { boatOrg: "fixture-org" },
			state: {
				phase: "ready",
				sandboxId: "bx_fixture",
				snapshotId: "snapshot-fixture",
				templateName: "ploy-project-fixture",
				machineDeleted: true,
			},
			phase: "ready",
			expiresAt: new Date(Date.now() - 60_000),
			...overrides,
		});
		return id;
	}

	async function createIssuer(projectId: string) {
		const id = randomUUID();
		await db.insert(tables.trustedBackendIssuer).values({
			id,
			organizationId,
			projectId,
			trustedBackendOwnerId: "fixture",
			backendPrincipalId: "fixture",
			backendDeploymentId: "fixture",
			issuerRevision: 1,
			keyRevision: 1,
			publicKey: "fixture",
			certifiedResourceOwnerScopeHash: "fixture",
			status: "active",
			publicMetadata: {},
		});
		return id;
	}

	/** Execution evidence is kept, so a project that has any cannot go. */
	async function createEvidence(projectId: string) {
		const issuerId = await createIssuer(projectId);
		await db.insert(tables.executionAllocation).values({
			id: randomUUID(),
			issuerId,
			organizationId,
			projectId,
			trustedBackendOwnerId: "fixture",
			taskOwnerId: "fixture",
			tenantId: "fixture",
			taskId: "fixture",
			logicalSandboxId: "fixture",
			issuerRevisionAtAdmission: 1,
			issuerKeyRevisionAtAdmission: 1,
			parentContentHash: "fixture",
			parentContentRevision: 1,
			binding: {},
			originalExecutionExpiresAt: new Date(),
			casRevision: 1,
			status: "closed",
		});
	}

	const exists = async (id: string) =>
		(await db.query.project.findFirst({
			where: { id: { eq: id } },
			columns: { id: true },
		})) !== undefined;
	const progress = async (projectId: string) =>
		await db.query.projectCleanup.findFirst({
			where: { projectId: { eq: projectId } },
		});
	const makeDue = async (projectId: string) =>
		await db
			.update(tables.projectCleanup)
			.set({ nextAttemptAt: sql`now()` })
			.where(eq(tables.projectCleanup.projectId, projectId));
	const warningsAbout = (projectId: string, from = warn) =>
		from.mock.calls
			.map(([message, fields]) => ({ message, ...Object(fields) }))
			.filter((entry) => entry.projectId === projectId);

	/** A second builder process: its own state, connections and log. */
	async function startOtherBuilder() {
		vi.resetModules();
		const builder = await import("./project-cleanup.js");
		const otherDb = await import("@meetploy/db");
		const other = await import("@meetploy/logger");
		return {
			cleanupDeletedProjects: builder.cleanupDeletedProjects,
			warn: vi.spyOn(other.logger, "warn"),
			error: vi.spyOn(other.logger, "error"),
			stop: async () => {
				await builder.stopProjectCleanup();
				await otherDb.closeDatabase();
			},
		};
	}

	/** Runs the pass the way the builder's main loop does. */
	async function passUntil(done: () => Promise<boolean>, timeout = 10_000) {
		await vi.waitFor(
			async () => {
				await cleanupDeletedProjects();
				expect(await done()).toBe(true);
			},
			{ timeout, interval: 50 },
		);
	}
	const passUntilGone = async (id: string) =>
		await passUntil(async () => !(await exists(id)));

	test("removes a deleted project and its files, and leaves live ones alone", async () => {
		const deleted = await createProject();
		const live = await createProject(ProjectStatus.ACTIVE);
		await passUntilGone(deleted);
		expect(files.get(deleted)).toEqual([]);
		expect(await exists(live)).toBe(true);
		expect(listed).toEqual([deleted]);
	});

	test("removes the projects of a deleted organization", async () => {
		const projects = await Promise.all(
			Array.from(
				{ length: 25 },
				async () => await createProject(ProjectStatus.ACTIVE),
			),
		);
		await createIssuer(projects[0]);
		await db
			.update(tables.organization)
			.set({ status: OrganizationStatus.DELETED })
			.where(eq(tables.organization.id, organizationId));
		await passUntil(async () => (await db.$count(tables.project)) === 0);
	});

	test("cleans up other projects while one is blocked, and backs off from that one", async () => {
		const blocked = await createProject();
		await createEvidence(blocked);
		const healthy = await createProject();
		await passUntilGone(healthy);
		await passUntil(async () => (await progress(blocked))?.attempts === 1);
		for (let pass = 0; pass < 20; pass++) {
			await cleanupDeletedProjects();
			await new Promise((resolve) => {
				setTimeout(resolve, 10);
			});
		}

		expect(await exists(blocked)).toBe(true);
		expect(error).not.toHaveBeenCalled();
		expect(warningsAbout(blocked)).toEqual([
			expect.objectContaining({
				attempt: 1,
				retryInSeconds: 60,
				reason: expect.stringMatching(
					/constraint execution_allocation_project_id_project_id_fkey on execution_allocation/,
				),
			}),
		]);
		// A failed attempt gives back everything it did in the database.
		expect(await db.$count(tables.trustedBackendIssuer)).toBe(1);
	});

	test("waits longer after each failure without repeating the storage cleanup", async () => {
		const blocked = await createProject();
		await createEvidence(blocked);
		const delays: number[] = [];
		for (let attempt = 1; attempt <= 8; attempt++) {
			await passUntil(
				async () => (await progress(blocked))?.attempts === attempt,
			);
			const { nextAttemptAt } = (await progress(blocked))!;
			delays.push(Math.round((nextAttemptAt.getTime() - Date.now()) / 60_000));
			await makeDue(blocked);
		}
		expect(delays).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
		expect(listed).toEqual([blocked]);
		expect(cleanupRetryDelayMs(5000)).toBe(3_600_000);
	});

	test("a hanging storage request holds up neither the caller nor other projects", async () => {
		const stuck = await createProject();
		hanging.add(stuck);
		await vi.waitFor(async () => {
			await cleanupDeletedProjects();
			expect(listed).toContain(stuck);
		});
		const healthy = await createProject();
		await passUntilGone(healthy);
		const started = Date.now();
		await cleanupDeletedProjects();
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(await exists(stuck)).toBe(true);
	});

	test("stopping the builder hands a running cleanup to the next one", async () => {
		const id = await createProject();
		hanging.add(id);
		await passUntil(async () => listed.includes(id));
		await stopProjectCleanup();
		expect(await progress(id)).toMatchObject({
			attempts: 0,
			claimToken: null,
			storageDeletedAt: null,
		});
		hanging.clear();
		await passUntilGone(id);
	});

	test("keeps a project whose files the storage refuses to delete", async () => {
		const id = await createProject();
		refusing.add(id);
		await passUntil(async () => (await progress(id))?.attempts === 1);
		expect(await progress(id)).toMatchObject({
			storageDeletedAt: null,
			lastReason: "Error: Storage refused to delete 1 files (AccessDenied)",
		});
		refusing.clear();
		await makeDue(id);
		await passUntilGone(id);
	});

	test("two builders share the work and the delay", async () => {
		const other = await startOtherBuilder();
		const blocked = await createProject();
		await createEvidence(blocked);
		const projects = await Promise.all(
			Array.from({ length: 20 }, async () => await createProject()),
		);
		await vi.waitFor(
			async () => {
				await Promise.all([
					cleanupDeletedProjects(),
					other.cleanupDeletedProjects(),
				]);
				expect(await db.$count(tables.project)).toBe(1);
				expect((await progress(blocked))?.attempts).toBe(1);
			},
			{ timeout: 10_000, interval: 20 },
		);
		await other.stop();
		expect([...listed].sort()).toEqual([blocked, ...projects].sort());
		expect([
			...warningsAbout(blocked),
			...warningsAbout(blocked, other.warn),
		]).toHaveLength(1);
		expect(error).not.toHaveBeenCalled();
		expect(other.error).not.toHaveBeenCalled();
	});

	test("a builder that died in the middle is replaced when its claim runs out", async () => {
		const id = await createProject();
		await db.insert(tables.projectCleanup).values({
			projectId: id,
			claimToken: "gone",
			nextAttemptAt: new Date(Date.now() + 60_000),
			storageDeletedAt: new Date(),
		});
		await cleanupDeletedProjects();
		expect(await exists(id)).toBe(true);
		await makeDue(id);
		await passUntilGone(id);
		expect(listed).toEqual([]);
	});

	test("a new builder that starts before the migration warns and goes on", async () => {
		const early = await startOtherBuilder();
		await createProject();
		await db.execute(sql`ALTER TABLE project_cleanup RENAME TO not_yet`);
		try {
			await early.cleanupDeletedProjects();
			await early.cleanupDeletedProjects();
		} finally {
			await db.execute(sql`ALTER TABLE not_yet RENAME TO project_cleanup`);
			await early.stop();
		}
		expect(
			early.warn.mock.calls.filter(
				([message]) =>
					message === "Could not look for deleted projects to clean up",
			),
		).toHaveLength(1);
		expect(early.error).not.toHaveBeenCalled();
	});

	test("waiting for a sandbox is quick, quiet and not a failure", async () => {
		const id = await createProject();
		await db.insert(tables.sandbox).values({
			organizationId,
			projectId: id,
			externalId: "fixture",
			volumeName: "fixture",
			image: "fixture",
			status: SandboxStatus.RUNNING,
		});
		await passUntil(async () => Boolean((await progress(id))?.waitingSince));
		const waiting = (await progress(id))!;
		expect(waiting.attempts).toBe(0);
		expect(waiting.nextAttemptAt.getTime() - Date.now()).toBeLessThan(6_000);
		expect(warningsAbout(id)).toEqual([]);
		expect(listed).toEqual([]);

		await db
			.update(tables.projectCleanup)
			.set({
				waitingSince: new Date(Date.now() - 3 * 3_600_000),
				nextAttemptAt: sql`now()`,
			})
			.where(eq(tables.projectCleanup.projectId, id));
		await passUntil(async () => (await progress(id))?.attempts === 1);
		expect(warningsAbout(id)).toEqual([
			expect.objectContaining({
				reason: "the sandbox service has to destroy a sandbox",
			}),
		]);
	});

	test("keeps a project until its counted requests are billed", async () => {
		const billed = await createProject();
		const unbilled = await createProject();
		const deploymentId = randomUUID();
		await db.insert(tables.deployment).values({
			id: deploymentId,
			projectId: unbilled,
			commitSha: "fixture",
			commitMessage: "fixture",
			branch: "main",
			sanitizedBranch: "main",
			url: deploymentId,
			status: DeploymentStatus.SUCCESS,
		});
		const hour = {
			deploymentId,
			periodStart: new Date("2026-01-01T10:00:00Z"),
			kind: "request" as const,
			requests: 1n,
			cpuTimeNs: 0n,
			requestBytes: 0n,
			responseBytes: 0n,
			informationalResponses: 0n,
			successResponses: 1n,
			redirectResponses: 0n,
			clientErrorResponses: 0n,
			serverErrorResponses: 0n,
			otherResponses: 0n,
		};
		await db
			.insert(tables.requestCounterBatch)
			.values({ ...hour, organizationId });
		await db.insert(tables.requestCounterHourly).values(hour);

		await passUntilGone(billed);
		await passUntil(async () =>
			Boolean((await progress(unbilled))?.waitingSince),
		);
		expect(await exists(unbilled)).toBe(true);
		expect(await progress(unbilled)).toMatchObject({
			attempts: 0,
			lastReason: "the worker has to bill counted requests",
		});
		expect(warn).not.toHaveBeenCalled();

		await db.delete(tables.requestCounterBatch);
		await makeDue(unbilled);
		await passUntilGone(unbilled);
		expect(await db.$count(tables.requestCounterHourly)).toBe(0);
	});

	test("waits for a canceled build that another builder has not stopped yet", async () => {
		const id = await createProject();
		const [deployment] = await db
			.insert(tables.deployment)
			.values({
				projectId: id,
				commitSha: randomUUID(),
				url: "https://cleanup.invalid",
				status: DeploymentStatus.BUILDING,
			})
			.returning();
		const key = `deployment:${deployment.id}`;
		await db.insert(tables.lock).values({ key, owner: "other-builder" });
		await passUntil(async () => Boolean((await progress(id))?.waitingSince));
		await makeDue(id);
		await passUntil(async () => (await progress(id))?.claimToken === null);
		expect(listed).toEqual([]);
		expect(
			await db.query.deployment.findFirst({
				where: { id: { eq: deployment.id } },
			}),
		).toMatchObject({ status: DeploymentStatus.CANCELED });

		await db.delete(tables.lock).where(eq(tables.lock.key, key));
		await makeDue(id);
		await passUntilGone(id);
	});

	describe("with recipe operations", () => {
		const outlive = async (projectId: string) => {
			await passUntil(async () =>
				Boolean((await progress(projectId))?.waitingSince),
			);
			await db
				.update(tables.projectCleanup)
				.set({
					createdAt: new Date(Date.now() - 25 * 3_600_000),
					nextAttemptAt: sql`now()`,
				})
				.where(eq(tables.projectCleanup.projectId, projectId));
		};
		const leftovers = async () =>
			await db.query.sandboxRecipeLeftover.findMany();

		test("leaves them to the sandbox service and finishes once it has settled them", async () => {
			const id = await createProject();
			const operationId = await createOperation(id);
			const healthy = await createProject();
			await passUntilGone(healthy);
			await passUntil(async () => Boolean((await progress(id))?.waitingSince));
			expect(await progress(id)).toMatchObject({ attempts: 0 });
			expect(warningsAbout(id)).toEqual([]);
			expect(error).not.toHaveBeenCalled();
			expect(await db.$count(tables.sandboxRecipeOperation)).toBe(1);

			await db
				.delete(tables.sandboxRecipeOperation)
				.where(eq(tables.sandboxRecipeOperation.id, operationId));
			await makeDue(id);
			await passUntilGone(id);
			expect(listed.filter((listing) => listing === id)).toHaveLength(1);
		});

		test("does not wait forever and records what may be left", async () => {
			const id = await createProject();
			const operationId = await createOperation(id, {
				phase: "failed",
				errorCode: "boat_provider_retryable",
				state: {
					phase: "setup",
					sandboxId: "bx_running",
					templateName: "ploy-project-fixture",
				},
			});
			await outlive(id);
			await passUntilGone(id);
			expect(await leftovers()).toEqual([
				expect.objectContaining({
					operationId,
					organizationId,
					projectId: id,
					providerOrg: "fixture-org",
					templateName: "ploy-project-fixture",
					templateStatus: "unverified",
					builderSandboxId: "bx_running",
					builderStatus: "unverified",
				}),
			]);
		});

		test("still respects a live lease, and takes over an expired one", async () => {
			const id = await createProject();
			const operationId = await createOperation(id, {
				phase: "pending",
				state: { phase: "pending", templateName: "ploy-project-fixture" },
				leaseOwner: "worker",
				leaseUntil: new Date(Date.now() + 60_000),
			});
			await outlive(id);
			await passUntil(async () => (await progress(id))?.claimToken === null);
			expect(await db.$count(tables.sandboxRecipeOperation)).toBe(1);

			await db
				.update(tables.sandboxRecipeOperation)
				.set({ leaseUntil: new Date(Date.now() - 1_000) })
				.where(eq(tables.sandboxRecipeOperation.id, operationId));
			await makeDue(id);
			await passUntilGone(id);
			expect(await leftovers()).toEqual([
				expect.objectContaining({
					operationId,
					builderStatus: "unverified",
					templateStatus: "none",
				}),
			]);
		});
	});
});
