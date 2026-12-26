import { randomUUID } from "node:crypto";

import { afterEach, expect, test, vi } from "vitest";

import { redisClient } from "@meetploy/cache";

import { redisAuthMarks as marks } from "./auth-marks.js";

const keys: string[] = [];
const newKey = () => {
	const key = `ploy-auth:test:mark:${randomUUID()}`;
	keys.push(key);
	return key;
};

afterEach(async () => {
	vi.restoreAllMocks();
	await redisClient.del(...keys, "none");
});

test("a mark goes away by itself and changes without lasting longer", async () => {
	const key = newKey();
	await marks.set(key, "a", 10);
	await redisClient.expire(key, 5);
	await marks.replace(key, "b");
	expect(await marks.get(key)).toBe("b");
	const ttl = await redisClient.ttl(key);
	expect(ttl).toBeGreaterThan(0);
	expect(ttl).toBeLessThanOrEqual(5);
});

test("a mark that is gone does not come back", async () => {
	const key = newKey();
	await marks.replace(key, "a");
	expect(await marks.get(key)).toBeNull();
});

test("only one request claims a mark, and only it releases it", async () => {
	const key = newKey();
	expect(await marks.claim(key, "a", 10)).toBe(true);
	expect(await marks.claim(key, "b", 10)).toBe(false);
	await marks.release(key, "b");
	expect(await marks.get(key)).toBe("a");
	await marks.release(key, "a");
	expect(await marks.claim(key, "b", 10)).toBe(true);
	expect(await redisClient.ttl(key)).toBeGreaterThan(0);
});

test("without Redis a request is asked to try again", async () => {
	vi.spyOn(redisClient, "get").mockRejectedValue(new Error("down"));
	await expect(marks.get("none")).rejects.toMatchObject({
		status: 503,
		headers: { "Retry-After": "1" },
	});
	vi.spyOn(redisClient, "get").mockReturnValue(new Promise(() => undefined));
	await expect(marks.get("none")).rejects.toMatchObject({ status: 503 });
});
