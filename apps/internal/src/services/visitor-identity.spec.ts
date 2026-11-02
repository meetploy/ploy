import crypto from "node:crypto";

import { afterAll, describe, expect, it } from "vitest";

import { redisClient } from "@/redis.js";

import { trackPageview, visitorHash } from "./visitor-identity.js";

const CHROME = "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36";
const MINUTE = 60 * 1000;

function site() {
	return `${crypto.randomUUID()}.example.test`;
}

function at(iso: string, plusMinutes = 0) {
	return new Date(Date.parse(iso) + plusMinutes * MINUTE);
}

async function view(host: string, timestamp: Date, ip = "203.0.113.7") {
	return await trackPageview({ host, ip, userAgent: CHROME, timestamp });
}

describe("cookieless visitor identity", () => {
	afterAll(async () => {
		await redisClient.quit();
	});

	it("hashes site, IP and user agent under the salt", () => {
		const hash = visitorHash("salt", "a.test", "203.0.113.7", CHROME);
		expect(hash).toMatch(/^[0-9a-f]{32}$/);
		expect(visitorHash("salt", "a.test", "203.0.113.7", CHROME)).toBe(hash);
		expect(visitorHash("other", "a.test", "203.0.113.7", CHROME)).not.toBe(
			hash,
		);
		expect(visitorHash("salt", "b.test", "203.0.113.7", CHROME)).not.toBe(hash);
		expect(visitorHash("salt", "a.test", "203.0.113.8", CHROME)).not.toBe(hash);
	});

	it("counts a visitor once a day and splits sessions after 30 idle minutes", async () => {
		const host = site();
		const start = "2026-11-02T10:00:00.000Z";

		const first = await view(host, at(start));
		const second = await view(host, at(start, 10));
		const afterBreak = await view(host, at(start, 45));

		expect(first).toMatchObject({ newVisitor: true, sessionPageview: 1 });
		expect(second).toMatchObject({ newVisitor: false, sessionPageview: 2 });
		expect(afterBreak).toMatchObject({ newVisitor: false, sessionPageview: 1 });
		expect(second.visitorHash).toBe(first.visitorHash);
	});

	it("keeps sessions apart per site and per network", async () => {
		const host = site();
		const timestamp = at("2026-11-02T10:00:00.000Z");

		expect((await view(host, timestamp)).newVisitor).toBe(true);
		expect((await view(site(), timestamp)).newVisitor).toBe(true);
		expect((await view(host, timestamp, "198.51.100.1")).newVisitor).toBe(true);
	});

	it("rotates the visitor at UTC midnight but continues an active session", async () => {
		const host = site();

		const before = await view(host, at("2026-11-01T23:50:00.000Z"));
		const after = await view(host, at("2026-11-02T00:05:00.000Z"));

		expect(after.visitorHash).not.toBe(before.visitorHash);
		expect(after).toMatchObject({ newVisitor: true, sessionPageview: 2 });
	});

	it("measures inactivity in event time, not arrival order", async () => {
		const host = site();
		const start = "2026-11-02T12:00:00.000Z";

		await view(host, at(start, 20));
		// Arrives late but happened earlier, inside the same session.
		const late = await view(host, at(start));

		expect(late).toMatchObject({ newVisitor: false, sessionPageview: 2 });
	});
});
