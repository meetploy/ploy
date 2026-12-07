import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import {
	DeploymentPreflightError,
	verifyDeploymentStarts,
} from "../../apps/builder/src/services/preflight.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import { setBuildLogSink } from "../../apps/builder/src/utils/add-log-entry.js";
import {
	db,
	DeploymentStatus,
	EnvironmentVariableKind,
	eq,
	inArray,
	tables,
} from "../../packages/db/src/index.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// The builder's preflight against a real handler: the handler resolves a
// deployment that is still uploading, loads it through the code path that
// serves traffic, and starts it. A deployment that cannot start must fail the
// build while the live deployment keeps serving.

const STARTUP_CPU_LIMIT_MS = 500;
const PREFLIGHT_URL = "http://localhost:8082";

describe("deployment preflight (e2e)", () => {
	const ctx = createE2EContext({
		testSuiteName: "preflight",
		projectDirname: import.meta.dirname,
		handlerEnv: { WORKER_STARTUP_CPU_LIMIT_MS: String(STARTUP_CPU_LIMIT_MS) },
	});
	const { projectId } = ctx.testConfig;
	const candidates: string[] = [];
	const buildLog: { deploymentId: string; level: string; message: string }[] =
		[];

	async function uploadSource(
		deploymentId: string,
		source: string,
	): Promise<void> {
		const dir = await mkdtemp(join(tmpdir(), "ploy-preflight-e2e-"));
		try {
			await writeFile(join(dir, "index.js"), source);
			const result = await uploadToS3(dir, projectId, deploymentId, "dynamic");
			expect(result.success).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}

	/** A deployment the builder has uploaded and not yet marked successful. */
	async function candidate(name: string): Promise<string> {
		const deploymentId = `e2e-preflight-${name}`;
		candidates.push(deploymentId);
		await db
			.insert(tables.deployment)
			.values({
				id: deploymentId,
				projectId,
				status: DeploymentStatus.UPLOADING,
				branch: "main",
				sanitizedBranch: "main",
				commitSha: "e2e0000000000000000000000000000000000001",
				url: `${deploymentId}.ploy.localtest.me`,
			})
			.onConflictDoUpdate({
				target: tables.deployment.id,
				set: { status: DeploymentStatus.UPLOADING },
			});
		return deploymentId;
	}

	async function preflight(deploymentId: string): Promise<unknown> {
		return await verifyDeploymentStarts(
			{ projectId, deploymentId },
			{ url: PREFLIGHT_URL },
		).catch((error: unknown) => error);
	}

	async function liveResponse(): Promise<string> {
		const response = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(response.status).toBe(200);
		return await response.text();
	}

	beforeAll(async () => {
		setBuildLogSink((deploymentId, level, message) => {
			buildLog.push({ deploymentId, level, message });
		});
		await setupE2EServices(ctx);
		await uploadSource(
			ctx.testConfig.deploymentId,
			'export default { fetch() { return new Response("live"); } };',
		);
		expect(await liveResponse()).toBe("live");
	}, 120000);

	afterAll(async () => {
		setBuildLogSink(() => undefined);
		if (candidates.length > 0) {
			await db
				.delete(tables.deployment)
				.where(inArray(tables.deployment.id, candidates));
		}
		await teardownE2EServices(ctx);
	});

	test("passes a normal worker without invoking its handlers", async () => {
		await rm(ctx.distDir, { recursive: true, force: true });
		const build = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(build.success).toBe(true);
		const deploymentId = await candidate("healthy");
		const upload = await uploadToS3(
			build.outputDir,
			projectId,
			deploymentId,
			"dynamic",
		);
		expect(upload.success).toBe(true);

		expect(await preflight(deploymentId)).toBeUndefined();
		expect(buildLog).toContainEqual(
			expect.objectContaining({
				deploymentId,
				message: "Deployment started successfully.",
			}),
		);
	}, 180000);

	test("fails a worker that throws at top level and keeps the live deployment", async () => {
		const deploymentId = await candidate("throws");
		await uploadSource(
			deploymentId,
			'throw new Error("DATABASE_URL is not set");\nexport default { fetch() { return new Response("never"); } };',
		);

		const failure = await preflight(deploymentId);

		expect(failure).toBeInstanceOf(DeploymentPreflightError);
		expect((failure as Error).message).toContain("DATABASE_URL is not set");
		expect(await liveResponse()).toBe("live");
	}, 60000);

	test("fails a worker whose env exceeds the runtime's limit", async () => {
		const deploymentId = await candidate("large-env");
		await uploadSource(
			deploymentId,
			'export default { fetch() { return new Response("ok"); } };',
		);
		const envVarId = `${projectId}-LARGE`;
		await db.insert(tables.environmentVariable).values({
			id: envVarId,
			projectId,
			key: "LARGE",
			value: "x".repeat(1_100_000),
			kind: EnvironmentVariableKind.PLAINTEXT,
		});

		try {
			const failure = await preflight(deploymentId);

			expect(failure).toBeInstanceOf(DeploymentPreflightError);
			expect((failure as Error).message).toContain("env size");
		} finally {
			await db
				.delete(tables.environmentVariable)
				.where(eq(tables.environmentVariable.id, envVarId));
		}
	}, 60000);

	// Only Ploy's workerd build enforces the startup CPU limit.
	test.skipIf(!process.env.WORKERD_BIN)(
		"fails a worker that exceeds the startup CPU limit",
		async () => {
			const deploymentId = await candidate("slow-start");
			await uploadSource(
				deploymentId,
				`const end = Date.now() + ${STARTUP_CPU_LIMIT_MS * 10};\nwhile (Date.now() < end) {}\nexport default { fetch() { return new Response("ok"); } };`,
			);

			const failure = await preflight(deploymentId);

			expect(failure).toBeInstanceOf(DeploymentPreflightError);
			expect((failure as Error).message).toContain(
				`startup CPU time limit of ${STARTUP_CPU_LIMIT_MS} ms`,
			);
		},
		60000,
	);

	test("warns instead of failing when the handler is unreachable", async () => {
		const deploymentId = await candidate("unreachable");

		await verifyDeploymentStarts(
			{ projectId, deploymentId },
			{ url: "http://127.0.0.1:1", retryDelayMs: 10 },
		);

		expect(buildLog).toContainEqual(
			expect.objectContaining({
				deploymentId,
				level: "warning",
				message: expect.stringContaining("the handler is unreachable"),
			}),
		);
	}, 60000);
});
