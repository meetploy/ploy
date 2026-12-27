import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	LIVE_LOG_STREAM,
	type QueuedLiveLogEntry,
	type QueuedRequestLogEntry,
	REQUEST_LOG_STREAM,
	streamsRedisClient,
} from "../../packages/cache/src/index.js";
import { waitForStreamEntry } from "../../vitest/setup/e2e-streams.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// Runs the handler with the memory limits the images configure, on a workerd
// build that has them (infra/install-workerd.sh). How the runtime stops one
// worker while others go on is tested with the runtime; this covers what the
// handler makes of it.

const MIB = 1024 * 1024;
const SECRET = "made-up-secret-4711";
const CONFIG = "workerd.memory-limit.capnp";

const workerd = process.env.WORKERD_BIN;
const hasMemoryLimits =
	workerd !== undefined &&
	readFileSync(workerd).includes("workerMemoryLimitBytes");

describe.skipIf(!hasMemoryLimits)("worker memory limit (e2e)", () => {
	const ctx = createE2EContext({
		testSuiteName: "memory-limit",
		projectDirname: import.meta.dirname,
		handlerEnv: { WORKERD_CONFIG: CONFIG },
	});
	const handlerDir = join(ctx.repoRoot, "apps/handler");
	let handlerOutput = "";

	const isGrowMemory = (entry: { url: string }) =>
		entry.url.startsWith(ctx.testConfig.deploymentBaseUrl) &&
		new URL(entry.url).pathname === "/grow-memory";

	beforeAll(async () => {
		copyFileSync(join(handlerDir, "workerd.capnp"), join(handlerDir, CONFIG));
		execFileSync(
			"sh",
			[
				join(ctx.repoRoot, "infra/configure-workerd-loader.sh"),
				join(handlerDir, CONFIG),
				workerd ?? "",
			],
			{
				env: {
					...process.env,
					WORKER_MEMORY_BUDGET_BYTES: String(128 * MIB),
					WORKER_MEMORY_LIMIT_BYTES: String(256 * MIB),
				},
			},
		);
		await setupE2EServices(ctx);
		for (const output of [
			ctx.handlerProcess?.stdout,
			ctx.handlerProcess?.stderr,
		]) {
			output?.on("data", (data: Buffer) => {
				handlerOutput += data.toString();
			});
		}

		await rm(ctx.distDir, { recursive: true, force: true }).catch(() => {});
		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(result.success).toBe(true);

		const upload = await uploadToS3(
			result.outputDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(upload.success).toBe(true);
	}, 180000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
		rmSync(join(handlerDir, CONFIG), { force: true });
		streamsRedisClient.disconnect();
	});

	test("a worker that grows is stopped and works again", async () => {
		const grown = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/grow-memory?slowly`,
			{ method: "POST", body: SECRET },
		);
		expect(grown.status).toBe(503);
		expect(await grown.text()).toBe("Worker exceeded its memory limit.\n");
		expect(grown.headers.get("X-Ploy-Error-Code")).toBe(
			"memory_limit_exceeded",
		);

		const next = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(next.status).toBe(200);
		expect(await next.json()).toMatchObject({ message: "hello world" });
	}, 60000);

	test("the handler's log names the worker and nothing of the request", () => {
		const line = handlerOutput
			.split("\n")
			.find((entry) =>
				entry.includes("stopped dynamic Worker at its memory limit"),
			);
		expect(line).toContain(
			`name = d-${ctx.testConfig.projectId}-${ctx.testConfig.deploymentId}`,
		);
		expect(line).toMatch(/memoryUsage = \d+/);
		expect(handlerOutput).not.toContain(SECRET);
	});

	test("the request log and the deployment's logs name the cause", async () => {
		const requestLog = await waitForStreamEntry<QueuedRequestLogEntry>(
			REQUEST_LOG_STREAM,
			(entry) => isGrowMemory(entry) && entry.outcome === "exceededMemory",
		);
		expect(requestLog?.deploymentId).toBe(ctx.testConfig.deploymentId);
		expect(requestLog?.statusCode).toBe(503);

		const liveLog = await waitForStreamEntry<QueuedLiveLogEntry>(
			LIVE_LOG_STREAM,
			(entry) =>
				entry.deploymentId === ctx.testConfig.deploymentId &&
				entry.level === "error" &&
				(entry.message.message ?? "").includes(
					"Worker exceeded its memory limit",
				),
		);
		expect(liveLog).toBeDefined();
	}, 60000);

	test("a worker that is stopped again is paused, and comes back", async () => {
		const grown = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/grow-memory`,
		);
		expect(grown.status).toBe(503);
		await grown.body?.cancel();

		const paused = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(paused.status).toBe(503);
		expect(paused.headers.get("X-Ploy-Error-Code")).toBe("memory_limit_paused");
		expect(await paused.text()).toContain("is paused for a moment");

		await expect
			.poll(
				async () => {
					const response = await fetch(ctx.testConfig.deploymentBaseUrl);
					await response.body?.cancel();
					return response.status;
				},
				{ interval: 1000, timeout: 20000 },
			)
			.toBe(200);
	}, 60000);
});
