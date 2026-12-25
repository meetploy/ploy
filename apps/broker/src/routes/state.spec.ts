import { beforeEach, describe, expect, it, vi } from "vitest";

import { withRequestLogContext } from "@meetploy/logger";
import { REQUEST_LOGS_HEADER } from "@meetploy/shared";

import { stateRoutes } from "./state.js";

import type * as loggerModule from "@meetploy/logger";

vi.mock("@meetploy/logger", async (importOriginal) => ({
	...(await importOriginal<typeof loggerModule>()),
	logger: {
		debug: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
	},
}));

interface DbCall {
	method: string;
	query: string;
	params?: unknown[];
	databaseId: string;
	organizationId?: string;
}

type DbResponder = (call: DbCall) => {
	status?: number;
	body?: unknown;
};

let calls: DbCall[] = [];
let sentHeaders: Headers[] = [];
let responder: DbResponder;

function installFetchMock(): void {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init: RequestInit) => {
			const call = JSON.parse(init.body as string) as DbCall;
			calls.push(call);
			sentHeaders.push(new Headers(init.headers));
			const { status = 200, body = {} } = responder(call);
			if (status >= 400) {
				return new Response(
					typeof body === "string" ? body : JSON.stringify(body),
					{
						status,
					},
				);
			}
			return new Response(JSON.stringify(body), { status });
		}),
	);
}

async function post(
	path: string,
	payload: Record<string, unknown>,
): Promise<Response> {
	return await stateRoutes.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
}

function okPrepare(results: unknown[]) {
	return {
		body: {
			results,
			success: true,
			meta: { rows_read: results.length, rows_written: 0 },
		},
	};
}

const BASE = {
	stateId: "state_abc",
	stateName: "default",
	organizationId: "org_1",
};

beforeEach(() => {
	calls = [];
	sentHeaders = [];
	installFetchMock();
});

it("tells the DB service which requests it must not record", async () => {
	responder = () => okPrepare([]);
	const get = async () => await post("/get", { ...BASE, key: "k" });
	await get();
	expect(
		sentHeaders.map((headers) => headers.get(REQUEST_LOGS_HEADER)),
	).toEqual(sentHeaders.map(() => null));

	sentHeaders = [];
	await withRequestLogContext({ requestLogs: "off" }, get);
	expect(sentHeaders.length).toBeGreaterThan(0);
	expect(
		sentHeaders.map((headers) => headers.get(REQUEST_LOGS_HEADER)),
	).toEqual(sentHeaders.map(() => "off"));
});

describe("state set", () => {
	it("persists value, metadata, expiration, and encoding", async () => {
		responder = () => okPrepare([]);

		const res = await post("/set", {
			...BASE,
			key: "k",
			value: "dmFsdWU=",
			encoding: "base64",
			metadata: { source: "test" },
			expiration: 1234,
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true });

		const insert = calls.find((c) => c.query.startsWith("INSERT"));
		expect(insert?.query).toContain(
			"INSERT OR REPLACE INTO kv (key, value, metadata, expiration, encoding)",
		);
		expect(insert?.params).toEqual([
			"k",
			"dmFsdWU=",
			JSON.stringify({ source: "test" }),
			1234,
			"base64",
		]);
	});

	it("defaults metadata/expiration/encoding for legacy set calls", async () => {
		responder = () => okPrepare([]);

		await post("/set", { ...BASE, key: "k", value: "hello" });

		const insert = calls.find((c) => c.query.startsWith("INSERT"));
		expect(insert?.params).toEqual(["k", "hello", null, null, "text"]);
	});
});

describe("state get", () => {
	it("returns value/metadata/encoding and filters on expiration", async () => {
		responder = (call) => {
			if (call.query.startsWith("SELECT")) {
				return okPrepare([
					{
						value: "dmFsdWU=",
						metadata: JSON.stringify({ source: "test" }),
						expiration: 9999999999,
						encoding: "base64",
					},
				]);
			}
			return okPrepare([]);
		};

		const res = await post("/get", { ...BASE, key: "k" });
		expect(await res.json()).toEqual({
			value: "dmFsdWU=",
			metadata: { source: "test" },
			expiration: 9999999999,
			encoding: "base64",
		});

		const select = calls.find((c) => c.query.startsWith("SELECT"));
		expect(select?.query).toContain("expiration IS NULL OR expiration >");
		// last param is the current-time bound
		expect(typeof select?.params?.at(-1)).toBe("number");
	});

	it("returns null defaults for a missing key", async () => {
		responder = () => okPrepare([]);

		const res = await post("/get", { ...BASE, key: "missing" });
		expect(await res.json()).toEqual({
			value: null,
			metadata: null,
			expiration: null,
			encoding: "text",
		});
	});
});

describe("state list", () => {
	it("paginates with a cursor when more keys remain", async () => {
		responder = (call) => {
			if (call.query.includes("LIMIT")) {
				// limit 2 → query asks for 3 rows; return 3 to signal hasMore
				return okPrepare([
					{ key: "user:1", metadata: null, expiration: null },
					{ key: "user:2", metadata: JSON.stringify({ n: 2 }), expiration: 50 },
					{ key: "user:3", metadata: null, expiration: null },
				]);
			}
			return okPrepare([]);
		};

		const res = await post("/list", { ...BASE, prefix: "user:", limit: 2 });
		const body = (await res.json()) as {
			keys: Array<{ name: string; metadata?: unknown; expiration?: number }>;
			list_complete: boolean;
			cursor?: string;
		};

		expect(body.list_complete).toBe(false);
		expect(body.cursor).toBe("user:2");
		expect(body.keys).toEqual([
			{ name: "user:1", metadata: undefined, expiration: undefined },
			{ name: "user:2", metadata: { n: 2 }, expiration: 50 },
		]);
	});

	it("marks the list complete when no more keys remain", async () => {
		responder = () =>
			okPrepare([{ key: "user:1", metadata: null, expiration: null }]);

		const res = await post("/list", { ...BASE, prefix: "user:", limit: 10 });
		const body = (await res.json()) as {
			list_complete: boolean;
			cursor?: string;
		};
		expect(body.list_complete).toBe(true);
		expect(body.cursor).toBeUndefined();
	});
});

describe("schema migration", () => {
	it("creates and migrates the kv table on a missing-column error, then retries", async () => {
		let firstSelect = true;
		responder = (call) => {
			if (call.method === "exec") {
				return { body: {} };
			}
			if (call.query.startsWith("SELECT") && firstSelect) {
				firstSelect = false;
				return { status: 500, body: "no such column: encoding" };
			}
			return okPrepare([
				{ value: "v", metadata: null, expiration: null, encoding: "text" },
			]);
		};

		const res = await post("/get", { ...BASE, key: "k" });
		expect(res.status).toBe(200);
		expect((await res.json()).value).toBe("v");

		const execQueries = calls
			.filter((c) => c.method === "exec")
			.map((c) => c.query);
		expect(
			execQueries.some((q) => q.includes("CREATE TABLE IF NOT EXISTS kv")),
		).toBe(true);
		expect(
			execQueries.filter((q) => q.startsWith("ALTER TABLE kv")).length,
		).toBe(3);
	});

	it("ignores duplicate-column errors during migration", async () => {
		let firstSet = true;
		responder = (call) => {
			if (call.method === "exec") {
				if (call.query.startsWith("ALTER")) {
					return { status: 500, body: "duplicate column name: metadata" };
				}
				return { body: {} };
			}
			if (call.query.startsWith("INSERT") && firstSet) {
				firstSet = false;
				return { status: 500, body: "no such table: kv" };
			}
			return okPrepare([]);
		};

		const res = await post("/set", { ...BASE, key: "k", value: "v" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true });
	});
});
