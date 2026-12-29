import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { redisClient } from "@meetploy/cache";
import { logger } from "@meetploy/logger";

import {
	countSignInAttempt,
	readSignInCounts,
	SIGN_IN_SPIKE_FAILURES,
	type SignInCounts,
} from "./auth-sign-in-counts.js";

import type { SignInAttempt } from "./auth/types.js";

const run = randomUUID().slice(0, 8);
let counter = 0;
const newProject = () => `counts-${run}-${String(++counter)}`;
/** A documentation /64 of its own per test address. */
const octets = () => Math.floor(Math.random() * 0xffff).toString(16);
const newAddress = () => `2001:db8:${octets()}:${octets()}::1`;

const attempt = (overrides: Partial<SignInAttempt> = {}): SignInAttempt => ({
	result: "wrong_password",
	email: `ada-${run}@example.com`,
	clientIp: "203.0.113.4",
	seenByEdge: true,
	...overrides,
});

async function counts(until: (counts: SignInCounts) => boolean) {
	return await vi.waitFor(
		async () => {
			const result = await readSignInCounts(100_000);
			if (!result || !until(result)) {
				throw new Error("not counted yet");
			}
			return result;
		},
		{ timeout: 10_000, interval: 50 },
	);
}

const attempts = (result: SignInCounts, projectId: string) => {
	const project = result.projects.find(
		(entry) => entry.projectId === projectId,
	);
	return project
		? project.success +
				project.wrongPassword +
				project.unknownEmail +
				project.refused
		: 0;
};

const storedKeys = () => redisClient.keys("ploy-auth:sign-in-counts:*");

describe("sign-in counts", () => {
	beforeEach(async () => {
		await vi.waitFor(() => {
			expect(redisClient.status).toBe("ready");
		});
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		for (const key of await storedKeys()) {
			if (key.includes(run)) {
				await redisClient.del(key);
			}
		}
	});

	it("counts each result and the distinct addresses and emails that failed", async () => {
		const projectId = newProject();
		countSignInAttempt(
			projectId,
			attempt({
				result: "success",
				clientIp: "203.0.113.6",
				email: `eve-${run}@example.com`,
			}),
		);
		countSignInAttempt(projectId, attempt());
		countSignInAttempt(projectId, attempt({ clientIp: "203.0.113.5" }));
		countSignInAttempt(
			projectId,
			attempt({ result: "unknown_email", email: `bob-${run}@example.com` }),
		);
		countSignInAttempt(
			projectId,
			attempt({ result: "refused", email: null, clientIp: null }),
		);
		const result = await counts((all) => attempts(all, projectId) === 5);
		expect(
			result.projects.find((project) => project.projectId === projectId),
		).toEqual({
			projectId,
			success: 1,
			wrongPassword: 2,
			unknownEmail: 1,
			refused: 1,
			failedAddresses: 2,
			failedEmails: 2,
		});
	});

	it("adds an address up across projects, only as the edge saw it", async () => {
		const [first, second] = [newProject(), newProject()];
		const address = newAddress();
		const before = new Set(
			(await readSignInCounts(100_000))?.addresses.map((e) => e.address),
		);
		for (let i = 0; i < 3; i++) {
			countSignInAttempt(first, attempt({ clientIp: address }));
			// Another address of the same subscriber.
			countSignInAttempt(
				second,
				attempt({ clientIp: address.replace("::1", "::2") }),
			);
			countSignInAttempt(
				second,
				attempt({ clientIp: newAddress(), seenByEdge: false }),
			);
		}
		countSignInAttempt(
			first,
			attempt({ clientIp: address, result: "success" }),
		);
		const result = await counts(
			(all) => attempts(all, first) === 4 && attempts(all, second) === 6,
		);
		expect(result.addresses.filter((e) => !before.has(e.address))).toEqual([
			{
				address: expect.stringMatching(/^[\da-f]{32}$/) as string,
				failures: 6,
				projects: 2,
			},
		]);
	});

	it("stores no readable email or address and nothing beyond 24 hours", async () => {
		const projectId = newProject();
		const address = newAddress();
		const email = `secret-${run}@example.com`;
		countSignInAttempt(projectId, attempt({ clientIp: address, email }));
		await counts((all) => attempts(all, projectId) === 1);
		const keys = await storedKeys();
		expect(keys.length).toBeGreaterThan(0);
		for (const key of keys) {
			const ttl = await redisClient.ttl(key);
			expect(ttl, key).toBeGreaterThan(0);
			expect(ttl, key).toBeLessThanOrEqual(24 * 60 * 60);
			const dump = (await redisClient.dumpBuffer(key))?.toString("latin1");
			const type = await redisClient.type(key);
			const listed =
				type === "zset"
					? (await redisClient.zrange(key, 0, -1)).join()
					: type === "set"
						? (await redisClient.smembers(key)).join()
						: "";
			const stored = key + (dump ?? "") + listed;
			expect(stored).not.toContain(`secret-${run}`);
			expect(stored).not.toContain(address.slice(0, -3));
		}
	});

	it("warns once when 200 addresses fail once each", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const projectId = newProject();
		const email = (i: number) => `user-${run}-${String(i)}@example.com`;
		for (let i = 0; i < 200; i++) {
			countSignInAttempt(
				projectId,
				attempt({ clientIp: `198.51.100.${String(i)}`, email: email(i) }),
			);
		}
		const result = await counts((all) => attempts(all, projectId) === 200);
		const project = result.projects.find((e) => e.projectId === projectId);
		expect(project?.wrongPassword).toBe(200);
		expect(Math.abs((project?.failedAddresses ?? 0) - 200)).toBeLessThan(10);
		await vi.waitFor(() => {
			expect(warn).toHaveBeenCalled();
		});
		expect(warn).toHaveBeenCalledTimes(1);
		const [message, details] = warn.mock.calls[0];
		expect(message).toBe("Many failed sign-ins on a Ploy Auth project");
		expect(details).toMatchObject({ projectId, successes: 0 });
		expect(JSON.stringify(warn.mock.calls)).not.toMatch(/198\.51|@example/);
	});

	it("stays quiet while sign-ins mostly succeed", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const projectId = newProject();
		const total = SIGN_IN_SPIKE_FAILURES + 5;
		for (let i = 0; i <= total; i++) {
			countSignInAttempt(projectId, attempt({ result: "success" }));
		}
		for (let i = 0; i < total; i++) {
			countSignInAttempt(projectId, attempt());
		}
		await counts((all) => attempts(all, projectId) === 2 * total + 1);
		expect(warn).not.toHaveBeenCalled();
	});

	it("skips counting while Redis is not ready", async () => {
		const pipeline = vi.spyOn(redisClient, "pipeline");
		const status = redisClient.status;
		redisClient.status = "reconnecting";
		try {
			countSignInAttempt(newProject(), attempt());
			expect(await readSignInCounts()).toBeNull();
		} finally {
			redisClient.status = status;
		}
		expect(pipeline).not.toHaveBeenCalled();
	});

	it("survives a Redis error without throwing", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(redisClient, "pipeline").mockImplementation(() => {
			throw new Error("connection lost");
		});
		countSignInAttempt(newProject(), attempt());
		await vi.waitFor(() => {
			expect(warn).toHaveBeenCalledWith(
				"Sign-in attempt not counted",
				expect.objectContaining({ error: "connection lost" }),
			);
		});
	});
});
