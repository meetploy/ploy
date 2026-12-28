import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { renderPlatformMetrics } from "@meetploy/instrumentation";

import {
	createNextjsCacheService,
	type NextjsCacheService,
} from "./nextjs-cache-service.js";
import {
	createNextjsCacheSwitch,
	NEXTJS_CACHE_SWITCH_FILE,
	NextjsCacheSwitch,
} from "./nextjs-cache-switch.js";
import { GLOBAL_STALE_KEY } from "./routes/nextjs-cache-scripts.js";
import { NEXTJS_CACHE_RUNTIME_ROUTE } from "./routes/nextjs-cache.js";
import {
	callerFor,
	createTestRedis,
	REDIS_HOST,
	REDIS_PORT,
	resetTestDb,
	scopeA,
	sleep,
	TEST_DB,
} from "./routes/nextjs-cache.test-helpers.js";

const redis = createTestRedis();

function disabledCount(operation: string): number {
	const line = renderPlatformMetrics()
		.split("\n")
		.find((entry) =>
			entry.startsWith(
				`ploy_nextjs_cache_operations_total{op="${operation}",outcome="disabled"}`,
			),
		);
	return line ? Number(line.split(" ").at(-1)) : 0;
}

function missing(): Error {
	return Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
}

describe("ISR cache off switch on a running broker", () => {
	let dir: string;
	let file: string;
	let service: NextjsCacheService;
	let call: ReturnType<typeof callerFor>;
	let stop: (() => Promise<void>) | undefined;

	const startService = (env: Record<string, string> = {}) => {
		service = createNextjsCacheService({
			env: {
				NEXTJS_CACHE_REDIS_DB: String(TEST_DB),
				NEXTJS_CACHE_DISABLED_FILE: file,
				...env,
			},
			checkScope: async () => true,
			connection: {
				host: REDIS_HOST,
				port: REDIS_PORT,
				password: process.env.REDIS_PASSWORD,
			},
		});
		const app = new Hono();
		app.post(NEXTJS_CACHE_RUNTIME_ROUTE, service.handler);
		call = callerFor(app);
	};
	const cacheSwitch = () => {
		if (!service.switch) {
			throw new Error("the cache started disabled");
		}
		return service.switch;
	};
	const entry = (lastModified: number) =>
		JSON.stringify({ value: { kind: "page" }, lastModified });

	beforeEach(async () => {
		await resetTestDb(redis);
		dir = await mkdtemp(join(tmpdir(), "ploy-isr-switch-"));
		file = join(dir, "disabled");
	});

	afterEach(async () => {
		await stop?.();
		stop = undefined;
		service.redis?.disconnect();
		await rm(dir, { recursive: true, force: true });
	});

	afterAll(() => {
		redis.disconnect();
	});

	it("turns the cache off and on by the file alone, without a restart", async () => {
		startService();
		await cacheSwitch().poll();
		expect(cacheSwitch().disabled()).toBe(false);
		expect(
			(await call(scopeA, "set", { key: "/a", value: entry(Date.now()) })).json,
		).toEqual({ success: true, stored: true });

		await writeFile(file, "true\n");
		await cacheSwitch().poll();
		const before = disabledCount("get");
		expect((await call(scopeA, "get", { key: "/a" })).json).toEqual({
			success: false,
			error: "disabled",
			value: null,
		});
		expect(
			(await call(scopeA, "set", { key: "/b", value: entry(Date.now()) })).json,
		).toEqual({ success: false, error: "disabled", stored: false });
		expect(disabledCount("get")).toBe(before + 1);

		await writeFile(file, "false\n");
		await cacheSwitch().poll();
		expect(cacheSwitch().disabled()).toBe(false);
		const read = (await call(scopeA, "get", { key: "/a" })).json;
		expect(read.success).toBe(true);
		expect(typeof read.value).toBe("string");
		// Nothing was written while it was off.
		expect((await call(scopeA, "get", { key: "/b" })).json).toMatchObject({
			success: true,
			value: null,
		});
	});

	it("re-enabling raises the global staleBefore, so a hit from before the toggle comes back stale", async () => {
		startService();
		await cacheSwitch().poll();
		// Redis's clock, so the comparison does not depend on host/VM skew.
		const [seconds, micros] = await redis.time();
		const lastModified =
			Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
		await call(scopeA, "set", { key: "/a", value: entry(lastModified) });
		const fresh = (await call(scopeA, "get", { key: "/a" })).json;
		expect(fresh.staleBefore as number).toBeLessThan(lastModified);
		expect(await redis.get(GLOBAL_STALE_KEY)).toBeNull();

		await writeFile(file, "1");
		await cacheSwitch().poll();
		await sleep(5);
		// A missing file is "enabled" again (the default).
		await rm(file);
		await cacheSwitch().poll();

		const marker = Number(await redis.get(GLOBAL_STALE_KEY));
		expect(marker).toBeGreaterThan(lastModified);
		expect(await redis.pttl(GLOBAL_STALE_KEY)).toBeGreaterThan(0);
		const after = (await call(scopeA, "get", { key: "/a" })).json;
		expect(after.success).toBe(true);
		expect(JSON.parse(after.value as string)).toMatchObject({ lastModified });
		// lastModified < staleBefore: the overrides serve this entry as stale
		// and regenerate it, never as a fresh hit (nextjs-isr-overrides.spec.ts,
		// "never serves an entry written before staleBefore as a fresh hit").
		expect(after.staleBefore).toBe(marker);
		expect(lastModified).toBeLessThan(after.staleBefore as number);
	});

	it("a broker restarted with the cache back on still serves entries from before the off period as stale", async () => {
		startService();
		await cacheSwitch().poll();
		const [seconds, micros] = await redis.time();
		const lastModified =
			Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
		await call(scopeA, "set", { key: "/a", value: entry(lastModified) });

		// Off, then the broker restarts (deploy, env change) with the switch
		// already back on: no in-process re-enable ever runs.
		await writeFile(file, "true");
		await cacheSwitch().poll();
		service.redis?.disconnect();
		await rm(file);
		startService();
		await cacheSwitch().poll();
		expect(cacheSwitch().disabled()).toBe(false);

		const after = (await call(scopeA, "get", { key: "/a" })).json;
		expect(JSON.parse(after.value as string)).toMatchObject({ lastModified });
		expect(lastModified).toBeLessThan(after.staleBefore as number);
	});

	it("acknowledges a revalidation while off once the off period is marked, and it holds after re-enabling", async () => {
		startService();
		await cacheSwitch().poll();
		const [seconds, micros] = await redis.time();
		const lastModified =
			Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
		await call(scopeA, "set", { key: "/a", value: entry(lastModified) });

		await writeFile(file, "true");
		await cacheSwitch().poll();
		expect(cacheSwitch().revalidationsCovered()).toBe(true);
		const keys = await redis.dbsize();
		expect(
			(await call(scopeA, "tags/revalidate", { tags: ["models"] })).json,
		).toEqual({
			success: true,
			stored: false,
			degraded: "project-stale",
			reason: "disabled",
		});
		// Nothing was written for it.
		expect(await redis.dbsize()).toBe(keys);
		expect((await call(scopeA, "get", { key: "/a" })).json).toMatchObject({
			success: false,
			error: "disabled",
		});

		await writeFile(file, "false");
		await cacheSwitch().poll();
		const after = (await call(scopeA, "get", { key: "/a" })).json;
		expect(lastModified).toBeLessThan(after.staleBefore as number);
	});

	it("polls the file on its own and starts enabled without it", async () => {
		startService({ NEXTJS_CACHE_SWITCH_POLL_MS: "20" });
		stop = service.startSweeper();
		await vi.waitFor(() => expect(cacheSwitch().disabled()).toBe(false));
		await writeFile(file, "TRUE");
		await vi.waitFor(() => expect(cacheSwitch().disabled()).toBe(true));
		await writeFile(file, "");
		await vi.waitFor(() => expect(cacheSwitch().disabled()).toBe(false));
	});
});

describe("NextjsCacheSwitch", () => {
	const quiet = () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
	};

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps the cache off until the staleBefore bump succeeds", async () => {
		quiet();
		let content: string | undefined = "true";
		const onEnable = vi
			.fn<() => Promise<unknown>>()
			.mockRejectedValueOnce(new Error("Redis unreachable"))
			.mockResolvedValueOnce(1234);
		const cacheSwitch = new NextjsCacheSwitch({
			defaultDisabled: false,
			onEnable,
			readSync: () => {
				throw missing();
			},
			read: async () => {
				if (content === undefined) {
					throw missing();
				}
				return content;
			},
		});
		await cacheSwitch.poll();
		expect(cacheSwitch.disabled()).toBe(true);

		content = undefined;
		await cacheSwitch.poll();
		expect(onEnable).toHaveBeenCalledTimes(1);
		expect(cacheSwitch.disabled()).toBe(true);

		await cacheSwitch.poll();
		expect(onEnable).toHaveBeenCalledTimes(2);
		expect(cacheSwitch.disabled()).toBe(false);

		await cacheSwitch.poll();
		expect(onEnable).toHaveBeenCalledTimes(2);
	});

	it("keeps the last known value when the file cannot be read", async () => {
		quiet();
		let fail = false;
		const cacheSwitch = new NextjsCacheSwitch({
			defaultDisabled: false,
			onEnable: async () => 1,
			readSync: () => {
				throw missing();
			},
			read: async () => {
				if (fail) {
					throw Object.assign(new Error("EACCES"), { code: "EACCES" });
				}
				return "true";
			},
		});
		await cacheSwitch.poll();
		expect(cacheSwitch.disabled()).toBe(true);
		fail = true;
		await cacheSwitch.poll();
		expect(cacheSwitch.disabled()).toBe(true);
	});

	it("reads the file at startup and uses NEXTJS_CACHE_DISABLED while it is missing", async () => {
		quiet();
		const onEnable = vi.fn(async () => 1);
		const absent = async (): Promise<string> => {
			throw missing();
		};
		const absentSync = (): string => {
			throw missing();
		};

		// No mount: the broker starts enabled.
		const enabled = createNextjsCacheSwitch({}, onEnable, absent, absentSync);
		expect(enabled.path).toBe(NEXTJS_CACHE_SWITCH_FILE);
		expect(enabled.disabled()).toBe(false);
		await enabled.poll();
		expect(enabled.disabled()).toBe(false);

		// No mount, env default on: stays off.
		const fromEnv = createNextjsCacheSwitch(
			{ NEXTJS_CACHE_DISABLED: "true" },
			onEnable,
			absent,
			absentSync,
		);
		expect(fromEnv.disabled()).toBe(true);
		await fromEnv.poll();
		expect(fromEnv.disabled()).toBe(true);

		// A disabled file holds from the first request after a restart.
		const markFromFile = vi.fn(async () => 1);
		const fromFile = createNextjsCacheSwitch(
			{ NEXTJS_CACHE_DISABLED_FILE: "/switch" },
			markFromFile,
			async () => "true",
			(path) => (path === "/switch" ? " true\n" : ""),
		);
		expect(fromFile.disabled()).toBe(true);
		expect(markFromFile).not.toHaveBeenCalled();
	});

	it("covers revalidations only once the off period is marked, retrying until it is", async () => {
		quiet();
		let content = "true";
		const onEnable = vi.fn(async () => 2);
		const onDisable = vi
			.fn<() => Promise<unknown>>()
			.mockRejectedValueOnce(new Error("Redis unreachable"))
			.mockResolvedValue(1);
		const cacheSwitch = new NextjsCacheSwitch({
			defaultDisabled: false,
			onEnable,
			onDisable,
			readSync: () => content,
			read: async () => content,
		});
		// Started off (e.g. after a restart): not covered until the marker is up.
		expect(cacheSwitch.disabled()).toBe(true);
		expect(cacheSwitch.revalidationsCovered()).toBe(false);
		await cacheSwitch.poll();
		expect(onDisable).toHaveBeenCalledTimes(1);
		expect(cacheSwitch.revalidationsCovered()).toBe(false);
		await cacheSwitch.poll();
		expect(onDisable).toHaveBeenCalledTimes(2);
		expect(cacheSwitch.revalidationsCovered()).toBe(true);
		await cacheSwitch.poll();
		expect(onDisable).toHaveBeenCalledTimes(2);

		content = "false";
		await cacheSwitch.poll();
		expect(onEnable).toHaveBeenCalledTimes(1);
		expect(cacheSwitch.disabled()).toBe(false);
		expect(cacheSwitch.revalidationsCovered()).toBe(false);

		// A new off period needs a new marker: writes happened in between.
		content = "true";
		onDisable.mockRejectedValueOnce(new Error("Redis unreachable"));
		await cacheSwitch.poll();
		expect(cacheSwitch.disabled()).toBe(true);
		expect(cacheSwitch.revalidationsCovered()).toBe(false);
	});
});
