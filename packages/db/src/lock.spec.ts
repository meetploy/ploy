import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import { logger } from "@meetploy/logger";

import { db } from "./db.js";
import {
	acquireLock,
	forceReleaseLock,
	releaseLock,
	renewLock,
} from "./lock.js";
import { lock } from "./schema.js";

const KEY = "lock-spec-key";

describe("lock", () => {
	beforeEach(async () => {
		await db.delete(lock);
	});

	afterAll(async () => {
		await db.delete(lock);
	});

	test("returns an owner token and blocks a second holder", async () => {
		const owner = await acquireLock(KEY);
		expect(owner).toEqual(expect.any(String));

		expect(await acquireLock(KEY)).toBeNull();
	});

	test("a held lock is no failed query in the log", async () => {
		const warn = vi.spyOn(logger, "warn");
		try {
			await acquireLock(KEY);
			expect(await acquireLock(KEY)).toBeNull();
			expect(
				warn.mock.calls.filter(([, details]) =>
					JSON.stringify(details ?? {}).includes("23505"),
				),
			).toEqual([]);
		} finally {
			warn.mockRestore();
		}
	});

	test("of many at once exactly one gets a free or an expired lock", async () => {
		for (const isExpired of [false, true]) {
			await db.delete(lock);
			if (isExpired) {
				await db.insert(lock).values({
					key: KEY,
					owner: "died",
					updatedAt: new Date(Date.now() - 10 * 60_000),
				});
			}
			const owners = (
				await Promise.all(Array.from({ length: 8 }, () => acquireLock(KEY)))
			).filter((owner) => owner !== null);
			expect(owners).toHaveLength(1);
			const rows = await db.query.lock.findMany({
				where: { key: { eq: KEY } },
			});
			expect(rows.map((row) => row.owner)).toEqual(owners);
		}
	});

	test("a stale owner cannot release the current holder's lock", async () => {
		const first = await acquireLock(KEY);
		expect(first).toEqual(expect.any(String));

		// Simulate the first holder overrunning: its row expires and a second
		// instance takes over.
		await db.delete(lock);
		const second = await acquireLock(KEY);
		expect(second).toEqual(expect.any(String));

		// The overrun holder now runs its cleanup. It must not remove the lock the
		// new holder is relying on.
		await releaseLock(KEY, first as string);

		const rows = await db.query.lock.findMany({ where: { key: { eq: KEY } } });
		expect(rows).toHaveLength(1);
		expect(rows[0].owner).toBe(second);
	});

	test("release by the true owner frees the lock", async () => {
		const owner = await acquireLock(KEY);
		await releaseLock(KEY, owner as string);

		expect(
			await db.query.lock.findMany({ where: { key: { eq: KEY } } }),
		).toHaveLength(0);
	});

	test("renew extends the lock only for its owner", async () => {
		const owner = await acquireLock(KEY);

		expect(await renewLock(KEY, owner as string)).toBe(true);
		expect(await renewLock(KEY, "someone-else")).toBe(false);
	});

	test("force release removes the lock regardless of owner", async () => {
		await acquireLock(KEY);
		await forceReleaseLock(KEY);

		expect(
			await db.query.lock.findMany({ where: { key: { eq: KEY } } }),
		).toHaveLength(0);
	});
});
