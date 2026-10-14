import { rm } from "fs/promises";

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
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// Exercises what only Ploy's workerd build (infra/install-workerd.sh) does:
// stop a dynamic worker at its CPU limit and report real cpuTime in the tail
// event. The npm `workerd` package has no limits and would run /burn-cpu to
// completion, so the suite only runs when CI points the handler at the fork
// via WORKERD_BIN. A fork regression that keeps booting but drops the limit
// or the tail fields fails here instead of in production.

const CPU_LIMIT_MS = 100;

async function latestStreamEntries<T>(
	stream: string,
	count: number,
): Promise<T[]> {
	const entries = await streamsRedisClient.xrevrange(
		stream,
		"+",
		"-",
		"COUNT",
		count,
	);
	return entries.flatMap(([, fields]) => {
		const index = fields.indexOf("data");
		return index === -1 ? [] : [JSON.parse(fields[index + 1]) as T];
	});
}

async function waitForStreamEntry<T>(
	stream: string,
	matches: (entry: T) => boolean,
	timeoutMs = 20000,
): Promise<T | undefined> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const entry = (await latestStreamEntries<T>(stream, 500)).find(matches);
		if (entry) {
			return entry;
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	return undefined;
}

describe.skipIf(!process.env.WORKERD_BIN)("worker CPU limit (e2e)", () => {
	const ctx = createE2EContext({
		testSuiteName: "cpu-limit",
		projectDirname: import.meta.dirname,
		internalEnv: { WORKER_CPU_LIMIT_MS_FREE: String(CPU_LIMIT_MS) },
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);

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
		streamsRedisClient.disconnect();
	});

	test("requests under the limit succeed", async () => {
		const response = await fetch(ctx.testConfig.deploymentBaseUrl);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ message: "hello world" });
	}, 60000);

	test("the runtime stops a request at its CPU limit", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/burn-cpu`,
		);

		expect(response.status).toBe(503);
		expect(await response.text()).toBe("Worker exceeded its CPU time limit.\n");
	}, 60000);

	test("the tail event reports the outcome and CPU time", async () => {
		const isBurnCpu = (entry: { url: string }) =>
			entry.url.startsWith(ctx.testConfig.deploymentBaseUrl) &&
			new URL(entry.url).pathname === "/burn-cpu";

		const requestLog = await waitForStreamEntry<QueuedRequestLogEntry>(
			REQUEST_LOG_STREAM,
			(entry) => isBurnCpu(entry) && entry.outcome === "exceededCpu",
		);
		expect(requestLog).toBeDefined();
		expect(requestLog?.deploymentId).toBe(ctx.testConfig.deploymentId);
		expect(requestLog?.statusCode).toBe(503);
		expect(requestLog?.cpuTime).toBeGreaterThan(CPU_LIMIT_MS / 2);
		expect(requestLog?.wallTime).toBeGreaterThan(0);

		const liveLog = await waitForStreamEntry<QueuedLiveLogEntry>(
			LIVE_LOG_STREAM,
			(entry) =>
				entry.deploymentId === ctx.testConfig.deploymentId &&
				entry.level === "error" &&
				(entry.message.message ?? "").includes(
					"Worker exceeded its CPU time limit",
				),
		);
		expect(liveLog).toBeDefined();
		expect(liveLog?.message.message).toMatch(/after \d+ ms of CPU time/);
	}, 60000);
});
