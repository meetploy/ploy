import { beforeEach, describe, expect, it, vi, afterAll } from "vitest";

const fixtureRedisEnvironmentKeys = [
	"EDGE_REDIS_HOST",
	"EDGE_REDIS_PORT",
	"EDGE_REDIS_PASSWORD",
	"REDIS_HOST",
	"REDIS_PORT",
	"REDIS_PASSWORD",
	"REDIS_STREAMS_HOST",
	"REDIS_STREAMS_PORT",
	"REDIS_STREAMS_PASSWORD",
	"REDIS_STREAM_MAX_LENGTH",
	"REDIS_DEAD_LETTER_STREAM_MAX_LENGTH",
];
const fixtureRedisEnvironment = Object.fromEntries(
	fixtureRedisEnvironmentKeys.map((key) => [key, process.env[key]]),
);
beforeEach(resetFixtureRedisEnvironment);
afterAll(restoreFixtureRedisEnvironment);

const redisMocks = vi.hoisted(() => ({
	xack: vi.fn(),
	xadd: vi.fn(),
	xdel: vi.fn(),
	on: vi.fn(),
	constructorOptions: [] as Record<string, unknown>[],
	disconnects: [] as ReturnType<typeof vi.fn>[],
}));

vi.mock("ioredis", () => {
	class MockRedis {
		public xack = redisMocks.xack;
		public xadd = redisMocks.xadd;
		public xdel = redisMocks.xdel;
		public on = redisMocks.on;
		public disconnect = vi.fn();

		public constructor(options: Record<string, unknown>) {
			redisMocks.constructorOptions.push(options);
			redisMocks.disconnects.push(this.disconnect);
		}
	}

	return {
		Redis: MockRedis,
	};
});

const loggerMocks = vi.hoisted(() => ({
	debug: vi.fn(),
	error: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
}));

vi.mock("@meetploy/logger", () => ({
	logger: loggerMocks,
}));

async function importRedisModule() {
	vi.resetModules();
	return await import("./redis.js");
}

describe("redis stream retention", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		redisMocks.constructorOptions.length = 0;
		redisMocks.disconnects.length = 0;
		delete process.env.REDIS_DEAD_LETTER_STREAM_MAX_LENGTH;
		delete process.env.REDIS_STREAM_MAX_LENGTH;
		delete process.env.REDIS_STREAMS_HOST;
		delete process.env.REDIS_STREAMS_PORT;
		delete process.env.REDIS_STREAMS_PASSWORD;
		delete process.env.REDIS_HOST;
		delete process.env.REDIS_PORT;
		delete process.env.REDIS_PASSWORD;
		redisMocks.xack.mockResolvedValue(1);
		redisMocks.xadd.mockResolvedValue("1-0");
		redisMocks.xdel.mockResolvedValue(1);
	});

	it("disconnects cache, stream, and AI usage clients during shutdown", async () => {
		const { closeRedisClient } = await importRedisModule();
		closeRedisClient();
		expect(redisMocks.disconnects).toHaveLength(3);
		for (const disconnect of redisMocks.disconnects) {
			expect(disconnect).toHaveBeenCalledOnce();
		}
	});

	it("connects streams client to the cache instance by default", async () => {
		process.env.REDIS_HOST = "cache-host";
		process.env.REDIS_PORT = "6400";
		await importRedisModule();

		const [cacheOptions, streamsOptions] = redisMocks.constructorOptions;
		expect(cacheOptions).toMatchObject({ host: "cache-host", port: 6400 });
		expect(streamsOptions).toMatchObject({ host: "cache-host", port: 6400 });
	});

	it("connects streams client to a dedicated instance when configured", async () => {
		process.env.REDIS_HOST = "cache-host";
		process.env.REDIS_STREAMS_HOST = "streams-host";
		process.env.REDIS_STREAMS_PORT = "6401";
		await importRedisModule();

		const [cacheOptions, streamsOptions] = redisMocks.constructorOptions;
		expect(cacheOptions).toMatchObject({ host: "cache-host" });
		expect(streamsOptions).toMatchObject({ host: "streams-host", port: 6401 });
	});

	it("keeps active streams bounded with approximate MAXLEN", async () => {
		const { BUILD_LOG_STREAM, publishLogEntry } = await importRedisModule();

		await publishLogEntry({
			id: "log_1",
			deploymentId: "dep_1",
			level: "info",
			message: { message: "hello" },
			createdAt: "2026-03-16T00:00:00.000Z",
		});

		expect(redisMocks.xadd).toHaveBeenCalledWith(
			BUILD_LOG_STREAM,
			"MAXLEN",
			"~",
			10000,
			"*",
			"data",
			expect.any(String),
		);
	});

	it("uses the configured active stream cap from env", async () => {
		process.env.REDIS_STREAM_MAX_LENGTH = "500";
		const { LIVE_LOG_STREAM, publishLiveLogEntry } = await importRedisModule();

		await publishLiveLogEntry({
			id: "log_1",
			createdAt: "2026-03-16T00:00:00.000Z",
			deploymentId: "dep_1",
			requestUrl: "https://example.com",
			level: "info",
			message: { message: "hello" },
			timestamp: "2026-03-16T00:00:00.000Z",
		});

		expect(redisMocks.xadd).toHaveBeenCalledWith(
			LIVE_LOG_STREAM,
			"MAXLEN",
			"~",
			500,
			"*",
			"data",
			expect.any(String),
		);
	});

	it("deletes acknowledged entries only after every ID is acknowledged", async () => {
		const {
			BUILD_LOG_CONSUMER_GROUP,
			BUILD_LOG_STREAM,
			acknowledgeLogEntries,
		} = await importRedisModule();

		redisMocks.xack.mockResolvedValueOnce(2);
		await acknowledgeLogEntries(["1-0", "2-0"]);

		expect(redisMocks.xack).toHaveBeenCalledWith(
			BUILD_LOG_STREAM,
			BUILD_LOG_CONSUMER_GROUP,
			"1-0",
			"2-0",
		);
		expect(redisMocks.xdel).toHaveBeenCalledWith(
			BUILD_LOG_STREAM,
			"1-0",
			"2-0",
		);
	});

	it("still deletes entries if Redis acknowledges fewer IDs than expected", async () => {
		const { BUILD_LOG_STREAM, acknowledgeLogEntries } =
			await importRedisModule();

		redisMocks.xack.mockResolvedValueOnce(1);

		await acknowledgeLogEntries(["1-0", "2-0"]);

		expect(redisMocks.xdel).toHaveBeenCalledWith(
			BUILD_LOG_STREAM,
			"1-0",
			"2-0",
		);
		expect(loggerMocks.warn).toHaveBeenCalledWith(
			"Some Redis stream entries were already acknowledged",
			expect.objectContaining({
				expectedCount: 2,
				acknowledgedCount: 1,
			}),
		);
	});

	it("keeps dead-letter streams bounded using the configured env value", async () => {
		process.env.REDIS_DEAD_LETTER_STREAM_MAX_LENGTH = "42";
		const {
			BUILD_LOG_CONSUMER_GROUP,
			BUILD_LOG_DEAD_LETTER_STREAM,
			BUILD_LOG_STREAM,
			moveToDeadLetterQueue,
		} = await importRedisModule();

		await moveToDeadLetterQueue(
			{
				id: "log_1",
				deploymentId: "dep_1",
				level: "error",
				message: { message: "boom" },
				createdAt: "2026-03-16T00:00:00.000Z",
				streamId: "9-0",
				deliveryCount: 21,
			},
			"Exceeded retries",
		);

		expect(redisMocks.xadd).toHaveBeenCalledWith(
			BUILD_LOG_DEAD_LETTER_STREAM,
			"MAXLEN",
			"~",
			42,
			"*",
			"data",
			expect.any(String),
			"reason",
			"Exceeded retries",
			"originalStreamId",
			"9-0",
			"failedAt",
			expect.any(String),
		);
		expect(redisMocks.xack).toHaveBeenCalledWith(
			BUILD_LOG_STREAM,
			BUILD_LOG_CONSUMER_GROUP,
			"9-0",
		);
		expect(redisMocks.xdel).toHaveBeenCalledWith(BUILD_LOG_STREAM, "9-0");
	});

	it("falls back to the default dead-letter cap when env is invalid", async () => {
		process.env.REDIS_DEAD_LETTER_STREAM_MAX_LENGTH = "0";
		const { BUILD_LOG_DEAD_LETTER_STREAM, moveToDeadLetterQueue } =
			await importRedisModule();

		await moveToDeadLetterQueue(
			{
				id: "log_1",
				deploymentId: "dep_1",
				level: "error",
				message: { message: "boom" },
				createdAt: "2026-03-16T00:00:00.000Z",
				streamId: "9-0",
				deliveryCount: 21,
			},
			"Exceeded retries",
		);

		expect(redisMocks.xadd).toHaveBeenCalledWith(
			BUILD_LOG_DEAD_LETTER_STREAM,
			"MAXLEN",
			"~",
			1000,
			"*",
			"data",
			expect.any(String),
			"reason",
			"Exceeded retries",
			"originalStreamId",
			"9-0",
			"failedAt",
			expect.any(String),
		);
		expect(loggerMocks.warn).toHaveBeenCalledWith(
			"Invalid Redis stream length configuration, using fallback",
			expect.objectContaining({
				envVar: "REDIS_DEAD_LETTER_STREAM_MAX_LENGTH",
				value: "0",
				fallback: 1000,
			}),
		);
	});
});
function resetFixtureRedisEnvironment() {
	for (const key of fixtureRedisEnvironmentKeys) {
		Reflect.deleteProperty(process.env, key);
	}
}
function restoreFixtureRedisEnvironment() {
	for (const key of fixtureRedisEnvironmentKeys) {
		const value = fixtureRedisEnvironment[key];
		if (value === undefined) {
			Reflect.deleteProperty(process.env, key);
		} else {
			process.env[key] = value;
		}
	}
}
