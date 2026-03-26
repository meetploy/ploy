import { transform } from "esbuild";
import { Hono } from "hono";
import { beforeEach, describe, expect, test } from "vitest";

import { STATE_RUNTIME_CODE } from "@/runtime/state-runtime.js";
import { createStateHandlers } from "@/services/state-service.js";
import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";

const SCHEMA = `
CREATE TABLE state_entries (
  state_name TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  metadata TEXT,
  expiration INTEGER,
  encoding TEXT NOT NULL DEFAULT 'text',
  PRIMARY KEY (state_name, key)
);
`;

interface RuntimeModule {
	initializeState: (
		stateName: string,
		serviceUrl: string,
	) => {
		put: (
			key: string,
			value: string | ArrayBuffer | ReadableStream,
			options?: { expirationTtl?: number; metadata?: unknown },
		) => Promise<void>;
		get: <T = unknown>(
			key: string | string[],
			type?:
				| "text"
				| "json"
				| "arrayBuffer"
				| "stream"
				| { type?: "json" | "text" | "arrayBuffer"; cacheTtl?: number },
		) => Promise<
			| T
			| string
			| ArrayBuffer
			| null
			| Map<string, T | string | ArrayBuffer | null>
		>;
		getWithMetadata: <T = unknown>(
			key: string,
			type?:
				| "text"
				| "json"
				| "arrayBuffer"
				| { type?: "json" | "text" | "arrayBuffer"; cacheTtl?: number },
		) => Promise<{
			value: T | string | ArrayBuffer | null;
			metadata: unknown | null;
		}>;
		list: (options?: {
			prefix?: string;
			limit?: number;
			cursor?: string;
		}) => Promise<{
			keys: Array<{ name: string; expiration?: number; metadata?: unknown }>;
			list_complete: boolean;
			cursor?: string;
		}>;
	};
}

async function loadRuntimeModule(): Promise<RuntimeModule> {
	const source = STATE_RUNTIME_CODE;
	const transformed = await transform(source, {
		loader: "ts",
		format: "esm",
		target: "es2022",
	});
	return (await import(
		`data:text/javascript;charset=utf-8,${encodeURIComponent(transformed.code)}`
	)) as RuntimeModule;
}

describe("state runtime Cloudflare KV compatibility", () => {
	let db: SqliteDatabase;
	let app: Hono;

	beforeEach(() => {
		db = openDatabase(":memory:");
		db.exec(SCHEMA);

		const handlers = createStateHandlers(db);
		app = new Hono();
		app.post("/state/get", handlers.getHandler);
		app.post("/state/set", handlers.setHandler);
		app.post("/state/delete", handlers.deleteHandler);
		app.post("/state/update", handlers.updateHandler);
		app.post("/state/list", handlers.listHandler);
		app.post("/state/get-with-metadata", handlers.getWithMetadataHandler);
	});

	test("supports Cloudflare-style options objects for get and getWithMetadata", async () => {
		const { initializeState } = await loadRuntimeModule();
		const binding = initializeState("KV", "https://mock");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return await app.request(new URL(url).pathname, init);
		};

		try {
			await binding.put("user:1", JSON.stringify({ id: 1 }), {
				expirationTtl: 60,
				metadata: { version: 3 },
			});

			const value = await binding.get<{ id: number }>("user:1", {
				type: "json",
				cacheTtl: 30,
			});
			expect(value).toEqual({ id: 1 });

			const withMetadata = await binding.getWithMetadata<{ id: number }>(
				"user:1",
				{
					type: "json",
					cacheTtl: 30,
				},
			);
			expect(withMetadata).toEqual({
				value: { id: 1 },
				metadata: { version: 3 },
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("supports bulk get with options objects", async () => {
		const { initializeState } = await loadRuntimeModule();
		const binding = initializeState("KV", "https://mock");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return await app.request(new URL(url).pathname, init);
		};

		try {
			await binding.put("user:1", JSON.stringify({ id: 1 }));
			await binding.put("user:2", JSON.stringify({ id: 2 }));

			const values = (await binding.get<{ id: number }>(
				["user:1", "user:2", "missing"],
				{
					type: "json",
					cacheTtl: 15,
				},
			)) as Map<string, { id: number } | null>;

			expect(values.get("user:1")).toEqual({ id: 1 });
			expect(values.get("user:2")).toEqual({ id: 2 });
			expect(values.get("missing")).toBeNull();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("round-trips binary values through arrayBuffer reads", async () => {
		const { initializeState } = await loadRuntimeModule();
		const binding = initializeState("KV", "https://mock");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return await app.request(new URL(url).pathname, init);
		};

		try {
			const input = new Uint8Array([65, 66, 67]).buffer;
			await binding.put("blob", input, {
				metadata: { kind: "binary" },
			});

			const value = (await binding.get("blob", "arrayBuffer")) as ArrayBuffer;
			expect(Array.from(new Uint8Array(value))).toEqual([65, 66, 67]);

			const withMetadata = await binding.getWithMetadata("blob", "arrayBuffer");
			expect(
				Array.from(new Uint8Array(withMetadata.value as ArrayBuffer)),
			).toEqual([65, 66, 67]);
			expect(withMetadata.metadata).toEqual({ kind: "binary" });
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("supports stream values and runtime-level list cursors", async () => {
		const { initializeState } = await loadRuntimeModule();
		const binding = initializeState("KV", "https://mock");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			return await app.request(new URL(url).pathname, init);
		};

		try {
			await binding.put(
				"logs:1",
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("hello"));
						controller.close();
					},
				}),
			);
			await binding.put("logs:2", "world");

			const stream = (await binding.get("logs:1", "stream")) as ReadableStream;
			const streamText = await new Response(stream).text();
			expect(streamText).toBe("hello");

			const firstPage = await binding.list({
				prefix: "logs:",
				limit: 1,
			});
			expect(firstPage.keys.map((key) => key.name)).toEqual(["logs:1"]);
			expect(firstPage.list_complete).toBe(false);
			expect(firstPage.cursor).toBe("logs:1");

			const secondPage = await binding.list({
				prefix: "logs:",
				limit: 1,
				cursor: firstPage.cursor,
			});
			expect(secondPage.keys.map((key) => key.name)).toEqual(["logs:2"]);
			expect(secondPage.list_complete).toBe(true);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
