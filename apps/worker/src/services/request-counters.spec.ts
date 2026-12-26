import { randomUUID } from "node:crypto";

import { Decimal } from "decimal.js";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { processBillingJob } from "@/jobs/billing.js";
import {
	startRequestCounterProcessor,
	stopRequestCounterProcessor,
} from "@/processors/request-counter-processor.js";
import { processRequestLogQueue } from "@/processors/request-log-queue-processor.js";

import {
	closeRedisClient,
	closeRequestCounters,
	countableRequest,
	countRequest,
	discardRequestCounterBatch,
	initRequestLogStreamConsumerGroup,
	publishRequestLogEntry,
	MAX_OPEN_REQUEST_COUNTERS,
	redisClient,
	REQUEST_COUNTER_OPEN_KEY,
	REQUEST_COUNTER_PENDING_KEY,
	REQUEST_LOG_STREAM,
	requestCounterBatchKey,
	streamsRedisClient,
} from "@meetploy/cache";
import { closeDatabase, db, eq, sql, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { WORKER_JOB_KINDS } from "@meetploy/shared";

import {
	processCounterBillingBatch,
	processLogBillingBatch,
} from "./billing-processor.js";
import {
	drainRequestCounters,
	forgetDiscardedBatches,
	storeRequestCounterBatch,
} from "./request-counters.js";

import type { CountedRequest } from "@meetploy/cache";

// Billing and draining work on everything they find.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

/** The Redis of the counters, behind a connection that a test can cut. */
const connection = await vi.hoisted(async () => {
	const { connect, createServer } = await import("node:net");
	let whenCut: (() => Promise<void>) | undefined;
	let reconnect: Promise<void> | undefined;
	const server = createServer((client) => {
		void (async () => {
			await reconnect;
			const redis = connect(
				Number(process.env.REDIS_PORT) || 6380,
				process.env.REDIS_HOST ?? "localhost",
			);
			let cutting = false;
			client.on("data", (data) => {
				cutting ||=
					whenCut !== undefined && /hincrby|incr\r/i.test(String(data));
				redis.write(data);
			});
			redis.on("data", (data) => {
				if (cutting && whenCut) {
					// Redis has run the command, but its answer never arrives.
					const done = whenCut;
					whenCut = undefined;
					reconnect = done();
					client.destroy();
					redis.destroy();
					return;
				}
				client.write(data);
			});
			client.on("error", () => redis.destroy());
			redis.on("error", () => client.destroy());
			client.on("close", () => redis.destroy());
			redis.on("close", () => client.destroy());
		})();
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	process.env.REDIS_STREAMS_HOST = "127.0.0.1";
	process.env.REDIS_STREAMS_PORT = String(
		(server.address() as { port: number }).port,
	);
	return {
		server,
		/** Loses the answer to the next count, then runs `then`. */
		cutAfterNextCount(then: () => Promise<void> = async () => undefined) {
			whenCut = then;
		},
	};
});

const HOUR_MS = 3_600_000;
const KINDS = ["request", ...WORKER_JOB_KINDS] as const;

type Request = Omit<CountedRequest, "deploymentId" | "organizationId">;

interface Fixture {
	organizationId: string;
	projectId: string;
	deployments: string[];
}

async function createProject(
	deploymentCount = 1,
	organizationId?: string,
): Promise<Fixture> {
	const id = randomUUID();
	if (!organizationId) {
		await db
			.insert(tables.organization)
			.values({ id, name: "Fixture", credits: "1000" });
	}
	const projectId = randomUUID();
	await db.insert(tables.project).values({
		id: projectId,
		name: "fixture",
		organizationId: organizationId ?? id,
		deploymentUrl: `${projectId}.example.test`,
	});
	const deployments: string[] = [];
	for (let index = 0; index < deploymentCount; index++) {
		const deploymentId = randomUUID();
		await db.insert(tables.deployment).values({
			id: deploymentId,
			projectId,
			commitSha: "abc123",
			commitMessage: "test",
			branch: "main",
			sanitizedBranch: "main",
			url: `${deploymentId}.example.test`,
		});
		deployments.push(deploymentId);
	}
	return { organizationId: organizationId ?? id, projectId, deployments };
}

function request(overrides: Partial<Request> = {}): Request {
	return {
		kind: "request",
		startedAt: new Date(),
		statusCode: 200,
		cpuTimeMs: 10,
		requestBytes: 100,
		responseBytes: 200,
		...overrides,
	};
}

async function count(fixture: Fixture, overrides: Partial<Request> = {}) {
	return await countRequest({
		...request(overrides),
		organizationId: fixture.organizationId,
		deploymentId: fixture.deployments[0],
	});
}

async function organization(id: string) {
	const row = await db.query.organization.findFirst({
		where: { id: { eq: id } },
	});
	if (!row) {
		throw new Error("Organization not found");
	}
	return row;
}

async function spent(organizationId: string): Promise<string> {
	return new Decimal(1000)
		.minus((await organization(organizationId)).credits)
		.toString();
}

async function hourly() {
	return await db.query.requestCounterHourly.findMany();
}

async function openBatches() {
	return await db.query.requestCounterBatch.findMany();
}

/** Makes a fresh batch, as if the worker stopped right after closing it. */
async function closeBatch(): Promise<string> {
	const [batchId, ...others] = await closeRequestCounters();
	expect(others).toEqual([]);
	return batchId;
}

beforeEach(async () => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await db.delete(tables.requestCounterBatch);
	await db.delete(tables.requestCounterHourly);
	await db.delete(tables.requestCounterDrain);
	await db.delete(tables.requestLog);
	const keys = await streamsRedisClient.keys("request_counters:*");
	if (keys.length > 0) {
		await streamsRedisClient.del(keys);
	}
});

afterAll(async () => {
	const keys = await streamsRedisClient.keys("request_counters:*");
	if (keys.length > 0) {
		await streamsRedisClient.del(keys);
	}
	closeRedisClient();
	connection.server.close();
	await closeDatabase();
	await database.drop();
});

describe("the bill", () => {
	/** Moves the clock that the billing statements read. */
	async function setDatabaseClock(time: string) {
		await db.execute(sql`create schema if not exists clock`);
		await db.execute(
			sql.raw(`create or replace function clock.now() returns timestamptz
				language sql stable as $$ select timestamptz '${time}' $$`),
		);
	}

	/** The same numbers in every run, so that a failure can be repeated. */
	function createRandom(seed: number) {
		let state = seed;
		return (max: number) => {
			state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
			return Math.floor((state / 2_147_483_648) * max);
		};
	}

	function createTraffic(
		size: number,
		start: string,
		end: string,
		random: (max: number) => number,
	) {
		const from = Date.parse(start);
		const span = Date.parse(end) - from;
		return Array.from({ length: size }, (_, index) => ({
			deployment: random(3),
			...request({
				kind: KINDS[random(KINDS.length)],
				startedAt: new Date(from + random(span)),
				// Mostly small and uneven, now and then large or not reported.
				cpuTimeMs:
					index % 17 === 0
						? undefined
						: index % 101 === 0
							? 29_000 + random(1000)
							: random(97),
				statusCode: [200, 204, 301, 404, 500, 503, 101, undefined][random(8)],
				requestBytes: index % 13 === 0 ? undefined : random(5000),
				responseBytes: index % 11 === 0 ? undefined : random(2_000_000),
			}),
		}));
	}

	async function publishLogged(
		fixture: Fixture,
		entry: ReturnType<typeof createTraffic>[number],
	) {
		await publishRequestLogEntry({
			id: randomUUID(),
			createdAt: entry.startedAt.toISOString(),
			timestamp: entry.startedAt.toISOString(),
			deploymentId: fixture.deployments[entry.deployment],
			method: "GET",
			path: "/",
			url: "https://example.test/",
			headers: {},
			statusCode: entry.statusCode,
			cpuTime: entry.cpuTimeMs,
			requestSize: entry.requestBytes,
			responseSize: entry.responseBytes,
			trigger: entry.kind === "request" ? undefined : entry.kind,
		});
	}

	test("is the same for logged and for counted requests, over a new hour and a new month", async () => {
		vi.stubEnv("WORKER_MONTHLY_CPU_MS_FREE", "900000");
		const name = new URL(process.env.DATABASE_URL ?? "").pathname.slice(1);
		await setDatabaseClock("2027-01-31T22:30:00Z");
		await db.execute(
			sql.raw(
				`alter database ${name} set search_path = clock, pg_catalog, public`,
			),
		);
		// Connections keep their search_path, so the pool's have to be replaced.
		await db.execute(
			sql`select pg_terminate_backend(pid) from pg_stat_activity
				where datname = current_database() and pid <> pg_backend_pid()`,
		);
		await db.execute(sql`set search_path = clock, pg_catalog, public`);

		await streamsRedisClient.del(REQUEST_LOG_STREAM);
		await initRequestLogStreamConsumerGroup();
		const logged = await createProject(3);
		const counted = await createProject(3);
		const random = createRandom(20_261_225);
		const limited: boolean[] = [];

		async function compare() {
			const full = await organization(logged.organizationId);
			const off = await organization(counted.organizationId);
			expect(new Decimal(off.credits).toString()).toBe(
				new Decimal(full.credits).toString(),
			);
			expect(off.usageCpuMs).toBe(full.usageCpuMs);
			expect(off.usagePeriodStart).toEqual(full.usagePeriodStart);
			expect(off.usageLimitedAt === null).toBe(full.usageLimitedAt === null);
			limited.push(off.usageLimitedAt !== null);
			return off;
		}

		async function run(traffic: ReturnType<typeof createTraffic>) {
			for (let start = 0; start < traffic.length; start += 500) {
				await Promise.all(
					traffic.slice(start, start + 500).map(async (entry) => {
						await publishLogged(logged, entry);
						const { deployment, ...rest } = entry;
						await countRequest({
							...rest,
							organizationId: counted.organizationId,
							deploymentId: counted.deployments[deployment],
						});
					}),
				);
				while ((await processRequestLogQueue()) > 0) {
					// Takes 100 entries at a time.
				}
				await drainRequestCounters();
				await processBillingJob();
				await compare();
			}
		}

		await run(
			createTraffic(
				3000,
				"2027-01-31T22:30:00Z",
				"2027-01-31T23:59:59.999Z",
				random,
			),
		);
		const january = await compare();
		expect(january.usagePeriodStart).toEqual(new Date("2027-01-01T00:00:00Z"));

		// Requests of January that are billed in February, and new ones.
		await setDatabaseClock("2027-02-01T00:00:03Z");
		await run([
			...createTraffic(
				500,
				"2027-01-31T23:59:00Z",
				"2027-01-31T23:59:59.999Z",
				random,
			),
			...createTraffic(
				2500,
				"2027-02-01T00:00:00Z",
				"2027-02-01T01:59:59.999Z",
				random,
			),
		]);
		const february = await compare();
		expect(february.usagePeriodStart).toEqual(new Date("2027-02-01T00:00:00Z"));
		expect(limited).toContain(true);
		expect(limited).toContain(false);

		const rows = await db.query.requestLog.findMany();
		expect(rows).toHaveLength(6000);
		expect(new Set(rows.map((row) => row.trigger ?? "request")).size).toBe(6);
		const position = (id: string) =>
			[...logged.deployments, ...counted.deployments].indexOf(id) % 3;
		const expected = new Map<string, number[]>();
		for (const row of rows) {
			const hour = Math.floor(row.timestamp.getTime() / HOUR_MS) * HOUR_MS;
			const key = `${position(row.deploymentId)} ${hour} ${row.trigger ?? "request"}`;
			const totals = expected.get(key) ?? Array<number>(10).fill(0);
			const status = Math.floor((row.statusCode ?? 0) / 100);
			for (const [index, value] of [
				1,
				(row.cpuTime ?? 0) * 1_000_000,
				row.requestSize ?? 0,
				row.responseSize ?? 0,
				...[1, 2, 3, 4, 5, 0].map((group) => (group === status ? 1 : 0)),
			].entries()) {
				totals[index] += value;
			}
			expected.set(key, totals);
		}
		const actual = new Map(
			(await hourly()).map((row) => [
				`${position(row.deploymentId)} ${row.periodStart.getTime()} ${row.kind}`,
				[
					row.requests,
					row.cpuTimeNs,
					row.requestBytes,
					row.responseBytes,
					row.informationalResponses,
					row.successResponses,
					row.redirectResponses,
					row.clientErrorResponses,
					row.serverErrorResponses,
					row.otherResponses,
				].map(Number),
			]),
		);
		expect(actual).toEqual(expected);
		await db.execute(sql`drop schema clock cascade`);
	}, 120_000);

	test("is the same for fractions of a millisecond", async () => {
		const logged = await createProject();
		const counted = await createProject();
		for (const cpuTimeMs of [0.001, 0.25, 1.5, 12.345, 0.1, 0.2]) {
			await db.insert(tables.requestLog).values({
				id: randomUUID(),
				deploymentId: logged.deployments[0],
				method: "GET",
				path: "/",
				url: "https://example.test/",
				headers: {},
				cpuTime: cpuTimeMs,
			});
			await count(counted, { cpuTimeMs });
		}
		await processLogBillingBatch(1000);
		await drainRequestCounters();
		await processCounterBillingBatch(1000);

		expect(await spent(counted.organizationId)).toBe(
			await spent(logged.organizationId),
		);
		expect((await organization(counted.organizationId)).usageCpuMs).toBe(
			(await organization(logged.organizationId)).usageCpuMs,
		);
	});

	test("goes to the organization the project belongs to when it is billed", async () => {
		const project = await createProject();
		const target = await createProject();
		await count(project);
		await drainRequestCounters();
		await db
			.update(tables.project)
			.set({ organizationId: target.organizationId })
			.where(eq(tables.project.id, project.projectId));
		await processCounterBillingBatch(1000);

		expect(await spent(project.organizationId)).toBe("0");
		expect(await spent(target.organizationId)).toBe("0.0002");
	});

	test("is still paid when the project is gone, and leaves no hourly row", async () => {
		const project = await createProject();
		await count(project);
		await drainRequestCounters();
		await count(project);
		await db
			.delete(tables.project)
			.where(eq(tables.project.id, project.projectId));
		await drainRequestCounters();
		await processCounterBillingBatch(1000);

		expect(await spent(project.organizationId)).toBe("0.0004");
		expect(await openBatches()).toEqual([]);
		expect(await hourly()).toEqual([]);
	});

	test("does not wait for a project that is being deleted", async () => {
		const project = await createProject();
		await count(project);
		await drainRequestCounters();
		await db.transaction(async (tx) => {
			await tx
				.delete(tables.project)
				.where(eq(tables.project.id, project.projectId));
			await processCounterBillingBatch(1000);
		});

		expect(await spent(project.organizationId)).toBe("0.0002");
		expect(await openBatches()).toEqual([]);
	});

	test("is paid once when billing runs twice at once", async () => {
		const project = await createProject();
		await count(project);
		await count(project, { kind: "workflow" });
		await drainRequestCounters();
		await Promise.all([
			processCounterBillingBatch(1000),
			processCounterBillingBatch(1000),
			processCounterBillingBatch(1000),
		]);

		expect(await spent(project.organizationId)).toBe("0.0003");
		expect((await organization(project.organizationId)).usageCpuMs).toBe(20);
	});

	test("is paid once when billing stops halfway", async () => {
		const project = await createProject();
		await count(project);
		await drainRequestCounters();
		await db.execute(sql`
			create function stop_billing() returns trigger language plpgsql
			as $$ begin raise exception 'stopped'; end $$`);
		await db.execute(sql`
			create trigger stop_billing before update on organization
			for each row execute function stop_billing()`);
		await expect(processCounterBillingBatch(1000)).rejects.toThrow();
		await db.execute(sql`drop function stop_billing cascade`);
		expect(await spent(project.organizationId)).toBe("0");
		expect(await hourly()).toEqual([]);

		await processCounterBillingBatch(1000);
		await processCounterBillingBatch(1000);
		expect(await spent(project.organizationId)).toBe("0.0002");
		expect(await hourly()).toHaveLength(1);
	});

	test("is complete when it takes several batches", async () => {
		const project = await createProject();
		for (const kind of KINDS) {
			await count(project, { kind });
		}
		await drainRequestCounters();
		expect(await processCounterBillingBatch(4)).toEqual({ hasMore: true });
		expect(await processCounterBillingBatch(4)).toEqual({ hasMore: false });
		expect(await spent(project.organizationId)).toBe("0.0011");
	});
});

describe("counting", () => {
	async function counted(): Promise<number> {
		while ((await processCounterBillingBatch(1000)).hasMore) {
			// Continues with the next batch.
		}
		return (await hourly()).reduce((sum, row) => sum + Number(row.requests), 0);
	}

	test("loses and doubles nothing while several workers drain and bill", async () => {
		const project = await createProject();
		let counting = true;
		const workers = Array.from({ length: 3 }, async () => {
			while (counting) {
				await drainRequestCounters();
				await processCounterBillingBatch(1000);
			}
		});
		for (let round = 0; round < 40; round++) {
			await Promise.all(Array.from({ length: 50 }, () => count(project)));
		}
		counting = false;
		await Promise.all(workers);
		await drainRequestCounters();

		expect(await counted()).toBe(2000);
		expect(await spent(project.organizationId)).toBe("0.4");
	});

	test.each([
		["closing the counters", async () => await closeBatch()],
		[
			"storing the batch",
			async () => {
				await storeRequestCounterBatch(await closeBatch());
			},
		],
		[
			"billing the stored batch",
			async () => {
				await storeRequestCounterBatch(await closeBatch());
				await processCounterBillingBatch(1000);
			},
		],
		[
			"discarding the batch",
			async () => {
				const batchId = await closeBatch();
				await storeRequestCounterBatch(batchId);
				await discardRequestCounterBatch(batchId);
			},
		],
	])("goes on after a worker stopped after %s", async (_, stopAfter) => {
		const project = await createProject();
		await count(project);
		await stopAfter();
		await count(project);
		await drainRequestCounters();
		await drainRequestCounters();

		expect(await counted()).toBe(2);
		expect(await db.query.requestCounterDrain.findMany()).toEqual([]);
		expect(
			await streamsRedisClient.exists(
				REQUEST_COUNTER_OPEN_KEY,
				REQUEST_COUNTER_PENDING_KEY,
			),
		).toBe(0);
	});

	test("ignores a worker that comes back after its batch was finished", async () => {
		const project = await createProject();
		await count(project);
		const batchId = await closeBatch();
		await drainRequestCounters();
		expect(await counted()).toBe(1);
		await storeRequestCounterBatch(batchId);
		await discardRequestCounterBatch(batchId);

		expect(await counted()).toBe(1);
	});

	test("remembers a stored batch for as long as it is in Redis", async () => {
		const project = await createProject();
		await count(project);
		const batchId = await closeBatch();
		await storeRequestCounterBatch(batchId);
		await forgetDiscardedBatches();
		await storeRequestCounterBatch(batchId);

		expect(await openBatches()).toHaveLength(1);
	});

	test("refuses what cannot be added, before anything is counted", async () => {
		const project = await createProject();
		for (const overrides of [
			{ cpuTimeMs: Number.NaN },
			{ cpuTimeMs: -1 },
			{ requestBytes: 1.5 },
			{ startedAt: new Date(Number.NaN) },
		]) {
			await expect(count(project, overrides)).rejects.toThrow(RangeError);
		}
		expect(await streamsRedisClient.exists(REQUEST_COUNTER_OPEN_KEY)).toBe(0);
	});

	test("counts what cannot be added as 0", async () => {
		const project = await createProject();
		const received = {
			...request({
				cpuTimeMs: Number.NaN,
				requestBytes: 1.5,
				responseBytes: -1,
				startedAt: new Date(Number.NaN),
			}),
			organizationId: project.organizationId,
			deploymentId: project.deployments[0],
		};
		const { request: countable, invalid } = countableRequest(received);
		expect(invalid).toEqual([
			"cpuTimeMs",
			"requestBytes",
			"responseBytes",
			"startedAt",
		]);
		await countRequest(countable);
		await drainRequestCounters();
		expect(await openBatches()).toMatchObject([
			{ requests: 1n, cpuTimeNs: 0n, requestBytes: 0n, responseBytes: 0n },
		]);

		const usable = { ...received, ...request() };
		expect(countableRequest(usable)).toEqual({ request: usable, invalid: [] });
	});
});

describe("a count whose answer is lost", () => {
	const stored = async () =>
		(await openBatches()).reduce((sum, row) => sum + Number(row.requests), 0);
	/** Long enough for the client to connect again and repeat what it would. */
	const reconnected = async () => {
		await vi.waitFor(
			async () => expect(await streamsRedisClient.ping()).toBe("PONG"),
			{ timeout: 5000 },
		);
		await new Promise((done) => setTimeout(done, 1000));
	};

	test("is sent a second time by an ordinary client", async () => {
		connection.cutAfterNextCount();
		expect(await streamsRedisClient.incr("fill:control")).toBe(2);
		await streamsRedisClient.del("fill:control");
	});

	test("is charged once", async () => {
		const project = await createProject();
		connection.cutAfterNextCount();
		await expect(count(project)).rejects.toThrow();
		await reconnected();
		await drainRequestCounters();
		expect(await stored()).toBe(1);

		await count(project);
		await drainRequestCounters();
		expect(await stored()).toBe(2);
	});

	test("is charged once when it was stored before the connection is back", async () => {
		const project = await createProject();
		let batches = 0;
		connection.cutAfterNextCount(async () => {
			// Another worker drains the counters meanwhile.
			const fields = await redisClient.hgetall(REQUEST_COUNTER_OPEN_KEY);
			batches = Object.keys(fields).length;
			await redisClient.rename(
				REQUEST_COUNTER_OPEN_KEY,
				requestCounterBatchKey("other"),
			);
			await redisClient.sadd(REQUEST_COUNTER_PENDING_KEY, "other");
		});
		await expect(count(project)).rejects.toThrow();
		expect(batches).toBeGreaterThan(0);
		await reconnected();
		await drainRequestCounters();
		await drainRequestCounters();
		expect(await stored()).toBe(1);
	});

	test("is not charged when Redis restarted and lost everything", async () => {
		const project = await createProject();
		await count(project);
		await drainRequestCounters();
		connection.cutAfterNextCount(async () => {
			await redisClient.del(await redisClient.keys("request_counters:*"));
		});
		await expect(count(project)).rejects.toThrow();
		await reconnected();
		expect(await redisClient.exists(REQUEST_COUNTER_OPEN_KEY)).toBe(0);
		await drainRequestCounters();
		expect(await stored()).toBe(1);
	});
});

describe("a full Redis", () => {
	const ROOM = 3 * 1024 * 1024;
	const KB = "x".repeat(1024);
	let settings: [string, string][];

	beforeEach(async () => {
		settings = await Promise.all(
			["maxmemory", "maxmemory-policy", "maxmemory-eviction-tenacity"].map(
				async (name): Promise<[string, string]> => [
					name,
					((await streamsRedisClient.config("GET", name)) as string[])[1],
				],
			),
		);
		const used = /^used_memory:(\d+)/m.exec(
			await streamsRedisClient.info("memory"),
		)?.[1];
		await streamsRedisClient.config(
			"SET",
			"maxmemory-policy",
			"volatile-lru",
			// Otherwise it lets a command through when dropping keys takes too long.
			"maxmemory-eviction-tenacity",
			100,
			"maxmemory",
			Number(used) + ROOM,
		);
	});

	afterEach(async () => {
		for (const setting of settings) {
			await streamsRedisClient.config("SET", ...setting);
		}
		const fill = await streamsRedisClient.keys("fill:*");
		if (fill.length > 0) {
			await streamsRedisClient.del(fill);
		}
	});

	/** How many keys Redis dropped to make room. */
	const dropped = async () =>
		Number(
			/^evicted_keys:(\d+)/m.exec(await streamsRedisClient.info("stats"))?.[1],
		);

	test("drops cached values, never the counters", async () => {
		const project = await createProject();
		const droppedBefore = await dropped();
		let counted = 0;
		for (let round = 0; round < 60; round++) {
			await Promise.all([
				...Array.from({ length: 100 }, () => count(project)),
				...Array.from({ length: 100 }, (_, index) =>
					streamsRedisClient.set(
						`fill:cache:${round}:${index}`,
						KB,
						"EX",
						3600,
					),
				),
			]);
			counted += 100;
			if (round % 20 === 10) {
				await closeBatch();
			} else if (round % 20 === 15) {
				await drainRequestCounters();
			}
		}
		expect((await dropped()) - droppedBefore).toBeGreaterThan(1000);
		// Nothing is kept per request.
		expect(
			(await streamsRedisClient.keys("request_counters:*")).length,
		).toBeLessThan(4);

		await drainRequestCounters();
		const batches = await openBatches();
		expect(batches.reduce((sum, row) => sum + Number(row.requests), 0)).toBe(
			counted,
		);
	});

	test("counts a request whole or not at all when nothing can be dropped", async () => {
		const project = await createProject();
		await count(project);
		const [, limit] = (await streamsRedisClient.config(
			"GET",
			"maxmemory",
		)) as string[];
		// Far below what Redis needs, so nothing it drops is enough.
		await streamsRedisClient.config("SET", "maxmemory", 1);

		await expect(count(project)).rejects.toThrow("OOM");
		// The counters cannot be closed either, and stay as they are.
		await expect(drainRequestCounters()).rejects.toThrow("OOM");
		expect(await streamsRedisClient.hvals(REQUEST_COUNTER_OPEN_KEY)).toContain(
			"1",
		);

		await streamsRedisClient.config("SET", "maxmemory", limit);
		await count(project);
		await drainRequestCounters();
		expect(await openBatches()).toMatchObject([{ requests: 2n }]);
	});
});

describe("counters nobody stores", () => {
	const bytes = async (key: string) =>
		(await streamsRedisClient.memory("USAGE", key, "SAMPLES", 0)) ?? 0;

	test("wait in one batch and one open set, however often storing fails", async () => {
		const project = await createProject();
		await db.execute(sql`alter table request_counter_batch rename to away`);
		try {
			for (let round = 0; round < 5; round++) {
				await count(project);
				await expect(drainRequestCounters()).rejects.toThrow();
			}
		} finally {
			await db.execute(sql`alter table away rename to request_counter_batch`);
		}
		expect(
			await streamsRedisClient.keys(requestCounterBatchKey("*")),
		).toHaveLength(1);
		await drainRequestCounters();
		await drainRequestCounters();
		const batches = await openBatches();
		expect(batches.map((batch) => Number(batch.requests)).sort()).toEqual([
			1, 4,
		]);
	});

	test("cannot take more than 50 MB of Redis", async () => {
		const project = await createProject();
		// Ids and hours as long as real ones.
		const field = (index: number) =>
			JSON.stringify([
				randomUUID(),
				randomUUID(),
				Math.floor(Date.now() / HOUR_MS),
				"workflow",
				`informationalResponses${index}`,
			]);
		for (let start = 0; start < MAX_OPEN_REQUEST_COUNTERS; start += 1000) {
			await streamsRedisClient.hset(
				REQUEST_COUNTER_OPEN_KEY,
				Object.fromEntries(
					Array.from({ length: 1000 }, (_, index) => [
						field(start + index),
						"123456789",
					]),
				),
			);
		}
		expect(2 * (await bytes(REQUEST_COUNTER_OPEN_KEY))).toBeLessThan(
			50_000_000,
		);
		await expect(count(project)).rejects.toThrow("Too many request counters");
		expect(await streamsRedisClient.hlen(REQUEST_COUNTER_OPEN_KEY)).toBe(
			MAX_OPEN_REQUEST_COUNTERS,
		);

		// A request that needs no new counter is still counted.
		await streamsRedisClient.del(REQUEST_COUNTER_OPEN_KEY);
		await count(project);
		const known = await streamsRedisClient.hgetall(REQUEST_COUNTER_OPEN_KEY);
		await streamsRedisClient.hset(
			REQUEST_COUNTER_OPEN_KEY,
			Object.fromEntries(
				Array.from({ length: MAX_OPEN_REQUEST_COUNTERS }, (_, index) => [
					String(index),
					"1",
				]),
			),
		);
		await count(project);
		for (const name of Object.keys(known)) {
			expect(
				Number(await streamsRedisClient.hget(REQUEST_COUNTER_OPEN_KEY, name)),
			).toBe(2 * Number(known[name]));
		}
	});
});

describe("stopping the worker", () => {
	/** Well below the 15 seconds a pod has to stop. */
	const LIMIT_MS = 6_000;

	async function stop(): Promise<number> {
		const start = performance.now();
		await stopRequestCounterProcessor();
		return performance.now() - start;
	}

	test("stores what was counted until then", async () => {
		const project = await createProject();
		startRequestCounterProcessor();
		await count(project);
		expect(await stop()).toBeLessThan(LIMIT_MS);
		expect(await openBatches()).toMatchObject([{ requests: 1n }]);
	});

	test("does not wait for a Redis that does not answer", async () => {
		const project = await createProject();
		await count(project);
		startRequestCounterProcessor();
		await streamsRedisClient.client("PAUSE", 8000);
		const duration = await stop();
		expect(duration).toBeGreaterThan(4000);
		expect(duration).toBeLessThan(LIMIT_MS);

		// Every command waits for the end of the pause.
		await drainRequestCounters();
		await vi.waitFor(
			async () => expect(await openBatches()).toMatchObject([{ requests: 1n }]),
			{ timeout: 5000 },
		);
	});

	// Last, because the processor waits after an error before it drains again.
	test("does not wait for a drain that is held up in Postgres", async () => {
		const project = await createProject();
		await count(project);
		startRequestCounterProcessor();
		await db.transaction(async (tx) => {
			await tx.execute(sql`select pg_advisory_xact_lock(1819242088)`);
			expect(await stop()).toBeLessThan(LIMIT_MS);
		});
		expect(await openBatches()).toEqual([]);

		// The next worker finds the closed batch.
		await drainRequestCounters();
		expect(await openBatches()).toMatchObject([{ requests: 1n }]);
	});
});

describe("what is stored", () => {
	test("is nothing about a single request", async () => {
		vi.stubEnv("WORKER_MONTHLY_CPU_MS_FREE", "1");
		const info = vi.spyOn(logger, "info");
		const project = await createProject();
		const before = await organization(project.organizationId);
		await count(project);
		// The open counters are all there is: no id, no expiry, no time.
		expect(await streamsRedisClient.keys("request_counters:*")).toEqual([
			REQUEST_COUNTER_OPEN_KEY,
		]);
		expect(await streamsRedisClient.ttl(REQUEST_COUNTER_OPEN_KEY)).toBe(-1);

		const batchId = await closeBatch();
		const fields = await streamsRedisClient.hkeys(
			requestCounterBatchKey(batchId),
		);
		const group = [
			project.deployments[0],
			project.organizationId,
			Math.floor(Date.now() / HOUR_MS),
			"request",
		];
		expect(fields.sort()).toEqual(
			[
				"cpuTimeNs",
				"requestBytes",
				"requests",
				"responseBytes",
				"successResponses",
			].map((name) => JSON.stringify([...group, name])),
		);

		await drainRequestCounters();
		const [batch] = await openBatches();
		expect(batch.periodStart.getTime() % HOUR_MS).toBe(0);
		await processBillingJob();
		const [row] = await hourly();
		expect(row.periodStart.getTime() % HOUR_MS).toBe(0);

		const after = await organization(project.organizationId);
		expect(after.credits).not.toBe(before.credits);
		expect(after.updatedAt).toEqual(before.updatedAt);
		expect(after.usageLimitedAt).not.toBeNull();
		expect((after.usageLimitedAt?.getTime() ?? 1) % HOUR_MS).toBe(0);
		expect(info).not.toHaveBeenCalled();
	});

	test("has no column that could tell the time of a request", async () => {
		const columns = await db.execute<{ name: string }>(sql`
			select table_name || '.' || column_name as name
			from information_schema.columns
			where table_name like 'request\\_counter\\_%'
				and data_type not in ('bigint')
			order by 1`);
		expect(columns.rows.map((row) => row.name)).toEqual([
			"request_counter_batch.deployment_id",
			"request_counter_batch.id",
			"request_counter_batch.kind",
			"request_counter_batch.organization_id",
			"request_counter_batch.period_start",
			"request_counter_drain.id",
			"request_counter_hourly.deployment_id",
			"request_counter_hourly.kind",
			"request_counter_hourly.period_start",
		]);
	});

	test("adds failures up by category", async () => {
		const project = await createProject();
		const failures: [Partial<Request>, number][] = [
			[{ statusCode: 503, failure: "platform_dependency" }, 1],
			[{ statusCode: 500, failure: "platform_runtime" }, 2],
			[{ statusCode: 503, failure: "application_input" }, 3],
			[{ statusCode: 500, failure: "application_exception" }, 4],
			[{ statusCode: 502, failure: "application_response" }, 5],
			[{ statusCode: 500 }, 6],
			// Broke off after the status.
			[{ statusCode: 200, failure: "application_exception" }, 1],
			[{ statusCode: 200 }, 7],
			[{ statusCode: 404 }, 7],
		];
		for (const [overrides, times] of failures) {
			for (let index = 0; index < times; index++) {
				await count(project, overrides);
			}
			// Each batch is added to the same hour.
			await drainRequestCounters();
			await processCounterBillingBatch(1000);
		}

		const rows = await hourly();
		const sum = (name: keyof (typeof rows)[number]) =>
			rows.reduce((total, row) => total + Number(row[name]), 0);
		expect({
			requests: sum("requests"),
			serverErrorResponses: sum("serverErrorResponses"),
			platformDependencyFailures: sum("platformDependencyFailures"),
			platformRuntimeFailures: sum("platformRuntimeFailures"),
			applicationInputFailures: sum("applicationInputFailures"),
			applicationExceptionFailures: sum("applicationExceptionFailures"),
			applicationResponseFailures: sum("applicationResponseFailures"),
			unknownFailures: sum("unknownFailures"),
		}).toEqual({
			requests: 36,
			serverErrorResponses: 21,
			platformDependencyFailures: 1,
			platformRuntimeFailures: 2,
			applicationInputFailures: 3,
			applicationExceptionFailures: 5,
			applicationResponseFailures: 5,
			unknownFailures: 6,
		});
	});

	test("goes away with the project", async () => {
		const project = await createProject();
		await count(project);
		await drainRequestCounters();
		await processCounterBillingBatch(1000);
		expect(await hourly()).toHaveLength(1);
		await db
			.delete(tables.project)
			.where(eq(tables.project.id, project.projectId));

		expect(await hourly()).toEqual([]);
	});
});
