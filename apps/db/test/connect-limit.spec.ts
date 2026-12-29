import dns from "node:dns";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";

import { startDbService } from "./start-db-service.js";

/**
 * Connections that hang before a request goes out, driven over the HTTP routes
 * of the DB service with the real time limits. The name of a database is the
 * host it is reached at, and `lookups` says how long finding that host takes.
 */

/** For the budget of a worker. */
const CONNECT_LIMIT_MS = 3_166;
/** A read does not wait for that: silence is enough. */
const READ_AGAIN_AFTER_MS = 1_500;
const HANGS = 60_000;

const { upstream, lookups } = vi.hoisted(() => {
	process.env.HOST = "127.0.0.1";
	return {
		upstream: { port: 0, tlsPort: 0 },
		lookups: new Map<string, number[]>(),
	};
});

vi.mock("@meetploy/cache", () => ({
	publishDbUsageLogEntry: async () => undefined,
}));
vi.mock("@meetploy/db", () => ({
	StorageMode: { BASIC: "basic", TURSO_CLOUD: "turso-cloud" },
	getStorageMode: () => "turso-cloud",
	ensureDatabasePlacement: async () => undefined,
	getDatabasePlacementWithPrimary: async (databaseId: string) => ({
		namespace: databaseId,
		storageGroupId: "test",
		url: databaseId.startsWith("tls-")
			? `https://127.0.0.1:${String(upstream.tlsPort)}`
			: `http://${databaseId}.test:${String(upstream.port)}`,
		authToken: databaseId,
	}),
	deleteTursoDatabaseStorage: vi.fn(),
	getTursoPitrOldestTimestamp: vi.fn(),
	getTursoReadOnlyGroupAuthToken: vi.fn(),
}));

/** The databases that receive statements but never answer. */
const silent = new Set<string>();
/** The database of every request that arrived. */
const received: string[] = [];
let tlsConnections = 0;
let dbServiceUrl: string;

const timesReceived = (id: string) =>
	received.filter((entry) => entry === id).length;

const database: Server = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk) => (body += String(chunk)));
	request.on("end", () => {
		const id = String(request.headers.authorization).replace("Bearer ", "");
		received.push(id);
		if (silent.has(id)) {
			return;
		}
		if (request.url === "/dump") {
			response.end("dump");
			return;
		}
		const { requests } = JSON.parse(body) as {
			requests: Array<{ type: string; batch?: { steps: unknown[] } }>;
		};
		const result = {
			cols: [{ name: "value", decltype: "INTEGER" }],
			rows: [[{ type: "integer", value: "1" }]],
			affected_row_count: 0,
			last_insert_rowid: null,
		};
		response.setHeader("Content-Type", "application/json");
		response.end(
			JSON.stringify({
				baton: null,
				base_url: null,
				results: requests.map(({ type, batch }) => ({
					type: "ok",
					response: {
						type,
						result: batch
							? {
									step_results: batch.steps.map(() => result),
									step_errors: batch.steps.map(() => null),
								}
							: result,
					},
				})),
			}),
		);
	});
});
/** Accepts connections and never says anything, so TLS is never set up. */
const mute = createTcpServer(() => tlsConnections++);

async function send(
	databaseId: string,
	body: Record<string, unknown>,
	budgetMs = 10_000,
) {
	const start = performance.now();
	const response = await fetch(`${dbServiceUrl}/`, {
		method: "POST",
		headers: { "X-Ploy-Db-Budget-Ms": String(budgetMs) },
		body: JSON.stringify({ databaseId, ...body }),
	});
	const { error } = (
		body.method === "dump" && response.ok ? {} : await response.json()
	) as { error?: string };
	return {
		ok: response.ok,
		notSent: response.headers.get("X-Ploy-Db-Not-Sent") === "true",
		code: response.headers.get("X-Ploy-Error-Code"),
		error,
		ms: performance.now() - start,
	};
}

const WRITE = { method: "prepare", query: "INSERT INTO t VALUES (1)" };
const READ = { method: "prepare", query: "SELECT 1 AS value" };

let warn: { mock: { calls: unknown[][] } };
const lines = (databaseId: string, message: string) =>
	warn.mock.calls
		.filter(
			([text, fields]) =>
				text === message &&
				(fields as { databaseId?: string }).databaseId === databaseId,
		)
		.map(([, fields]) => fields);

beforeAll(async () => {
	const lookup = dns.lookup;
	vi.spyOn(dns, "lookup").mockImplementation(((
		host: string,
		options: dns.LookupOptions,
		callback: () => void,
	) => {
		if (!host.endsWith(".test")) {
			lookup(host, options, callback);
			return;
		}
		const ms = lookups.get(host.replace(".test", ""))?.shift() ?? 0;
		setTimeout(() => {
			lookup("127.0.0.1", options, callback);
		}, ms).unref();
	}) as typeof dns.lookup);
	warn = vi.spyOn(logger, "warn");
	await new Promise<void>((resolve) =>
		database.listen(0, "127.0.0.1", resolve),
	);
	await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
	upstream.port = (database.address() as AddressInfo).port;
	upstream.tlsPort = (mute.address() as AddressInfo).port;
	dbServiceUrl = await startDbService();
	// Nothing is given up before the service has seen a request go out.
	expect((await send("first", WRITE)).ok).toBe(true);
});

afterAll(() => {
	database.closeAllConnections();
	database.close();
	mute.close();
	vi.restoreAllMocks();
});

describe.concurrent("a connection that hangs", () => {
	it.each([
		["statement", WRITE],
		["batch", { method: "batch", statements: [WRITE, WRITE] }],
		["migration", { method: "migrate", query: WRITE.query }],
	])(
		"is given up twice, and the %s was certainly not sent",
		async (kind, body) => {
			const id = `hangs-${kind}`;
			lookups.set(id, [HANGS, HANGS]);

			const answer = await send(id, body);

			expect(answer).toMatchObject({
				ok: false,
				notSent: true,
				code: "timeout",
			});
			expect(answer.error).toContain("nothing was sent");
			expect(answer.ms).toBeGreaterThan(2 * CONNECT_LIMIT_MS);
			expect(answer.ms).toBeLessThan(2 * CONNECT_LIMIT_MS + 1_500);
			expect(lines(id, "Retrying libSQL request")).toHaveLength(1);
			expect(lines(id, "DB write stalled")).toEqual([
				expect.objectContaining({
					databaseId: id,
					outcome: "not_sent",
					mayHaveCommitted: false,
					errorCode: "UND_ERR_CONNECT_TIMEOUT",
				}),
			]);
			expect(timesReceived(id)).toBe(0);
		},
		20_000,
	);

	it("is given up while TLS is being set up", async () => {
		const answer = await send("tls-hangs", WRITE);
		expect(answer).toMatchObject({ ok: false, notSent: true });
		expect(answer.ms).toBeLessThan(2 * CONNECT_LIMIT_MS + 1_500);
		expect(lines("tls-hangs", "Retrying libSQL request")).toHaveLength(1);
	}, 20_000);

	it.each([
		["write", WRITE, CONNECT_LIMIT_MS],
		["read", READ, READ_AGAIN_AFTER_MS],
	])(
		"is replaced for a %s by one that works, and it runs once",
		async (kind, body, replacedAfterMs) => {
			const id = `once-${kind}`;
			// The first connection still comes about, after it was given up.
			lookups.set(id, [CONNECT_LIMIT_MS + 2_000]);

			const answer = await send(id, body);

			expect(answer).toMatchObject({ ok: true });
			expect(answer.ms).toBeGreaterThan(replacedAfterMs - 50);
			expect(answer.ms).toBeLessThan(replacedAfterMs + 1_500);
			await sleep(CONNECT_LIMIT_MS + 1_000);
			expect(timesReceived(id)).toBe(1);
			expect(lines(id, "DB write stalled")).toEqual([]);
		},
		20_000,
	);

	it("costs a read nothing when the early copy hangs as well", async () => {
		lookups.set("hangs-twice", [HANGS, HANGS]);

		const answer = await send("hangs-twice", READ);

		// The replacement of the first connection, as soon as without that copy.
		expect(answer).toMatchObject({ ok: true });
		expect(answer.ms).toBeGreaterThan(CONNECT_LIMIT_MS);
		expect(answer.ms).toBeLessThan(CONNECT_LIMIT_MS + 1_000);
		expect(timesReceived("hangs-twice")).toBe(1);
	}, 20_000);

	it("is given up three times for a read, which was certainly not sent", async () => {
		lookups.set("hangs-read", [HANGS, HANGS, HANGS]);

		const answer = await send("hangs-read", READ);

		expect(answer).toMatchObject({ ok: false, notSent: true, code: "timeout" });
		expect(answer.ms).toBeGreaterThan(2 * CONNECT_LIMIT_MS);
		expect(answer.ms).toBeLessThan(2 * CONNECT_LIMIT_MS + 1_500);
		expect(lines("hangs-read", "Retrying libSQL request")).toHaveLength(2);
		expect(timesReceived("hangs-read")).toBe(0);
	}, 20_000);

	it("has more time when the caller has more", async () => {
		lookups.set("patient", [7_000, HANGS]);
		expect(await send("patient", WRITE, 30_000)).toMatchObject({ ok: true });
		expect(timesReceived("patient")).toBe(1);
	}, 20_000);

	it("is replaced for a dump as well", async () => {
		lookups.set("dumped", [HANGS]);
		expect(await send("dumped", { method: "dump" })).toMatchObject({
			ok: true,
		});
		expect(timesReceived("dumped")).toBe(1);
	}, 20_000);

	it("counts as unanswered, so that a stall does not pile them up", async () => {
		const id = "tls-crowd";
		const before = tlsConnections;
		const answers = await Promise.all(
			Array.from({ length: 300 }, async (_, index) => {
				await sleep(index * 50);
				return await send(id, WRITE);
			}),
		);
		expect(answers.every(({ ok, notSent }) => !ok && notSent)).toBe(true);
		// 100, and then one every 2 s.
		expect(tlsConnections - before).toBeLessThanOrEqual(100 + 15 + 2);
	}, 40_000);

	it("is not given up when it is only slow", async () => {
		lookups.set("slow", [2_000]);
		expect(await send("slow", WRITE)).toMatchObject({ ok: true });
		expect(timesReceived("slow")).toBe(1);
		expect(lines("slow", "Retrying libSQL request")).toEqual([]);
	}, 20_000);

	it("did not carry a write whose time ends first", async () => {
		lookups.set("short", [HANGS]);
		const answer = await send("short", WRITE, 2_000);
		expect(answer).toMatchObject({ ok: false, notSent: true });
		expect(answer.ms).toBeLessThan(2_000);
		expect(lines("short", "DB write stalled")).toEqual([
			expect.objectContaining({ outcome: "not_sent", mayHaveCommitted: false }),
		]);
	}, 20_000);
});

describe.concurrent("a write that went out", () => {
	it.each([
		["on a new connection", "silent-new", [], 1],
		["on the second connection", "silent-second", [HANGS], 1],
		["on a connection that was used before", "silent-kept", [], 2],
	])(
		"may have been applied when no answer comes: %s",
		async (_where, id, hangs, times) => {
			lookups.set(id, hangs);
			if (id === "silent-kept") {
				expect((await send(id, WRITE)).ok).toBe(true);
			}
			silent.add(id);

			const answer = await send(id, WRITE);

			expect(answer).toMatchObject({ ok: false, notSent: false });
			expect(answer.error).toContain("may have been applied");
			expect(answer.ms).toBeGreaterThan(9_400);
			expect(timesReceived(id)).toBe(times);
			expect(lines(id, "DB write stalled")).toEqual([
				expect.objectContaining({
					outcome: "unknown",
					mayHaveCommitted: true,
					errorCode: "ETIMEDOUT",
				}),
			]);
		},
		20_000,
	);
});
