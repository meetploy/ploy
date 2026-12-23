import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";

import { cacheRoutes } from "./cache.js";

const redis = new Redis({
	host: process.env.REDIS_HOST ?? "localhost",
	port: Number(process.env.REDIS_PORT) || 6380,
	password: process.env.REDIS_PASSWORD,
});
const organizationId = `cacheroute${Date.now()}`;

const call = async (path: string, body: object) => {
	const response = await cacheRoutes.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			cacheId: "id",
			cacheName: "c",
			organizationId,
			key: "k",
			...body,
		}),
	});
	return { status: response.status, body: await response.json() };
};

describe("cache routes", () => {
	afterAll(async () => {
		await call("/delete", {});
		await redis.quit();
	});

	it.each([
		["text", "text"],
		[5, "5"],
		[true, "true"],
		[null, ""],
		[undefined, ""],
	])("stores %j as %j", async (value, stored) => {
		expect((await call("/set", { value, ttl: 60 })).status).toBe(200);
		expect((await call("/get", {})).body).toEqual({
			success: true,
			value: stored,
		});
	});
});
