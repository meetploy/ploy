import { beforeEach, describe, expect, it, vi } from "vitest";

const redis = vi.hoisted(() => ({
	usedMemory: 0,
	entries: new Map<string, string>(),
}));

vi.mock("ioredis", () => ({
	Redis: class {
		public on(): this {
			return this;
		}
		public info(): Promise<string> {
			return Promise.resolve(
				`# Memory\r\nused_memory:${String(redis.usedMemory)}\r\nmaxmemory:1000\r\n`,
			);
		}
		public get(key: string): Promise<string | null> {
			return Promise.resolve(redis.entries.get(key) ?? null);
		}
		public set(key: string, value: string): Promise<"OK"> {
			redis.entries.set(key, value);
			return Promise.resolve("OK");
		}
		public setex(key: string, _ttl: number, value: string): Promise<"OK"> {
			return this.set(key, value);
		}
	},
}));

async function call(action: string, body: Record<string, unknown>) {
	const { cacheRoutes } = await import("./cache.js");
	return await cacheRoutes.request(`/${action}`, {
		method: "POST",
		body: JSON.stringify({ organizationId: "org", cacheName: "c", ...body }),
	});
}

describe("cache routes", () => {
	beforeEach(() => {
		vi.resetModules();
		redis.entries.clear();
		redis.usedMemory = 0;
	});

	it("stores and returns entries", async () => {
		expect((await call("set", { key: "a", value: "1" })).status).toBe(200);
		expect((await call("set", { key: "b", value: "2", ttl: 5 })).status).toBe(
			200,
		);

		expect(await (await call("get", { key: "a" })).json()).toEqual({
			success: true,
			value: "1",
		});
		expect(redis.entries.get("org:c:b")).toBe("2");
	});

	it("keeps memory free for other data when Redis is filling up", async () => {
		redis.entries.set("org:c:kept", "1");
		redis.usedMemory = 900;

		for (const ttl of [null, 60]) {
			const response = await call("set", { key: "new", value: "2", ttl });
			expect(response.status).toBe(503);
		}

		expect(redis.entries.has("org:c:new")).toBe(false);
		expect(await (await call("get", { key: "kept" })).json()).toEqual({
			success: true,
			value: "1",
		});
	});
});
