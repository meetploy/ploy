import { mkdtemp, rm, writeFile } from "fs/promises";
import { Agent, get } from "http";
import { tmpdir } from "os";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import { db } from "../../packages/db/src/index.js";
import { startRedisProxy } from "../../vitest/setup/e2e-redis.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

const OUTAGE_MS = 10_000;

// One worker that reads the cache in every way it can be called and never
// catches the error. The binding is kept at module scope on purpose.
const WORKER = `
const reads = [];
let cache;

async function read(caller) {
	const entry = { caller, startedAt: Date.now() };
	reads.push(entry);
	try {
		return await cache.get("key");
	} catch (error) {
		entry.error = error.message;
		throw error;
	} finally {
		entry.ms = Date.now() - entry.startedAt;
	}
}

export default {
	async fetch(request, env, ctx) {
		cache ??= env.CACHE;
		switch (new URL(request.url).pathname) {
			case "/reads":
				return Response.json({ reads });
			case "/fill":
				await cache.set("key", "stored");
				return new Response("ok");
			case "/start": {
				const { messageId } = await env.TASKS.send({});
				const { executionId } = await env.FLOW.trigger({});
				return Response.json({ messageId, executionId });
			}
			case "/background":
				ctx.waitUntil(read("background").catch(() => undefined));
				return new Response("ok");
			default:
				return new Response(await read("request"));
		}
	},
	async message(event, env) {
		cache ??= env.CACHE;
		await read("message");
	},
	workflows: {
		flow: {
			handler: async ({ step }) =>
				await step.run("read", async () => await read("workflow")),
		},
	},
};
`;

interface Read {
	caller: "request" | "background" | "message" | "workflow";
	ms: number;
	error?: string;
}

// The broker runs with its own retry timing here.
describe("cache outage", () => {
	const ctx = createE2EContext({
		testSuiteName: "cache-outage",
		projectDirname: import.meta.dirname,
	});
	ctx.testConfig.queueBindings = [{ bindingName: "TASKS", queueName: "tasks" }];
	ctx.testConfig.workflowBindings = [
		{ bindingName: "FLOW", workflowName: "flow" },
	];
	let redis: Awaited<ReturnType<typeof startRedisProxy>>;
	let distDir: string;

	const call = async (path: string, headers: Record<string, string> = {}) => {
		const startedAt = Date.now();
		const response = await fetch(ctx.testConfig.deploymentBaseUrl + path, {
			headers,
		});
		const text = await response.text();
		return { status: response.status, text, ms: Date.now() - startedAt };
	};

	beforeAll(async () => {
		redis = await startRedisProxy(Number(process.env.REDIS_PORT) || 6380);
		ctx.brokerEnv = { REDIS_PORT: String(redis.port) };
		await setupE2EServices(ctx);
		distDir = await mkdtemp(join(tmpdir(), "cache-outage-"));
		await writeFile(join(distDir, "index.js"), WORKER);
		const upload = await uploadToS3(
			distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(upload.success).toBe(true);
	}, 90000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
		await redis?.stop();
		if (distDir) {
			await rm(distDir, { recursive: true, force: true });
		}
	}, 30000);

	test("keeps a connection to the broker that a busy worker left unused", async () => {
		const agent = new Agent({ keepAlive: true, maxSockets: 1 });
		const callBroker = async () =>
			await new Promise<boolean>((resolve, reject) => {
				const request = get({ port: 4005, agent }, (response) => {
					response.resume();
					response.on("end", () => resolve(request.reusedSocket));
				});
				request.on("error", reject);
			});

		expect(await callBroker()).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 8000));
		expect(await callBroker()).toBe(true);
		agent.destroy();
	}, 20000);

	test("ends requests after about a second, and queue messages and workflows get through", async () => {
		expect((await call("/fill")).status).toBe(200);

		await redis.stop();
		const outageStartedAt = Date.now();
		const over = new Promise<void>((resolve, reject) => {
			setTimeout(() => redis.start().then(resolve, reject), OUTAGE_MS);
		});
		const { messageId, executionId } = JSON.parse(
			(await call("/start")).text,
		) as { messageId: string; executionId: string };
		await new Promise((resolve) => setTimeout(resolve, 2500));

		const [request, forged] = await Promise.all([
			call("/"),
			call("/", {
				"X-Ploy-Queue-Message": "message",
				"X-Ploy-Queue-Name": "tasks",
				"X-Ploy-Workflow-Execute": "execution",
				"X-Ploy-Workflow-Name": "flow",
				"X-Ploy-Trusted-Internal": "true",
			}),
		]);
		for (const { status, ms } of [request, forged]) {
			expect.soft(status).toBe(503);
			expect.soft(ms).toBeGreaterThan(900);
			expect.soft(ms).toBeLessThan(2500);
		}
		const paused = await call("/");
		expect.soft(paused.status).toBe(503);
		expect.soft(paused.ms).toBeLessThan(500);
		await call("/background");
		expect(Date.now() - outageStartedAt).toBeLessThan(OUTAGE_MS);

		await over;
		await expect
			.poll(
				async () => {
					const message = await db.query.queueMessage.findFirst({
						where: { id: messageId },
					});
					const execution = await db.query.workflowExecution.findFirst({
						where: { id: executionId },
					});
					return { message: message?.status, workflow: execution?.status };
				},
				{ timeout: 30_000, interval: 500 },
			)
			.toEqual({ message: "acknowledged", workflow: "completed" });
		expect((await call("/")).text).toBe("stored");

		// The list is in memory, so all of them ran in one worker instance.
		const { reads } = JSON.parse((await call("/reads")).text) as {
			reads: Read[];
		};
		const by = (caller: Read["caller"]) =>
			reads.filter((read) => read.caller === caller);
		expect(by("request").length).toBeGreaterThanOrEqual(4);
		expect(by("background")).toEqual([
			expect.objectContaining({ error: expect.stringContaining("paused") }),
		]);
		for (const caller of ["message", "workflow"] as const) {
			const [first] = by(caller);
			expect(first.ms).toBeGreaterThan(5000);
			expect(by(caller).at(-1)?.error).toBeUndefined();
			expect(by(caller).length).toBeLessThanOrEqual(2);
		}
	}, 90000);
});
