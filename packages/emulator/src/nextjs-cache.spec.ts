import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getPloyContext, initPloyForDev as initNextjs } from "@meetploy/nextjs";

import { initPloyForDev as initCli } from "./nextjs-dev.js";
import * as mockServerModule from "./services/mock-server.js";
import * as sqliteModule from "./utils/sqlite.js";

import type { CacheBinding } from "@meetploy/types";

const bindings = { CACHE: "default", ALIAS: "default", OTHER: "other" };
const startMockServer = mockServerModule.startMockServer;
const initializeDatabases = sqliteModule.initializeDatabases;

describe.each(["nextjs", "cli-managed", "cli-standalone"] as const)(
	"%s cache bindings",
	(adapter) => {
		let projectDir: string;
		let server: mockServerModule.MockServer | undefined;
		let databases: sqliteModule.DatabaseManager | undefined;
		const originalCwd = process.cwd();
		const globalKeys = [
			"__PLOY_DEV_INITIALIZED__",
			"__PLOY_DEV_CONTEXT__",
			Symbol.for("__ploy-context__"),
		];
		let descriptors: (PropertyDescriptor | undefined)[];
		let originalListeners: Map<
			"exit" | "SIGINT" | "SIGTERM",
			(NodeJS.ExitListener | NodeJS.SignalsListener)[]
		>;

		beforeEach(async () => {
			projectDir = await mkdtemp(join(tmpdir(), "ploy-dev-cache-"));
			process.chdir(projectDir);
			descriptors = globalKeys.map((key) =>
				Object.getOwnPropertyDescriptor(globalThis, key),
			);
			for (const key of globalKeys) {
				Reflect.deleteProperty(globalThis, key);
			}
			originalListeners = new Map(
				(["exit", "SIGINT", "SIGTERM"] as const).map((event) => [
					event,
					event === "exit"
						? process.listeners("exit")
						: process.listeners(event),
				]),
			);
			vi.stubEnv("NODE_ENV", "development");
			vi.stubEnv("PLOY_MOCK_SERVER_URL", "");
			vi.spyOn(sqliteModule, "initializeDatabases").mockImplementation(
				(...args) => {
					databases = initializeDatabases(...args);
					return databases;
				},
			);
			vi.spyOn(mockServerModule, "startMockServer").mockImplementation(
				async (db, config, options) => {
					server = await startMockServer(db, config, { ...options, port: 0 });
					return server;
				},
			);
		});

		afterEach(async () => {
			for (const [event, listeners] of originalListeners) {
				for (const listener of event === "exit"
					? process.listeners("exit")
					: process.listeners(event)) {
					if (!listeners.includes(listener)) {
						process.removeListener(event, listener);
					}
				}
			}
			await server?.close();
			databases?.close();
			server = undefined;
			databases = undefined;
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
			for (const [index, key] of globalKeys.entries()) {
				const descriptor = descriptors[index];
				if (descriptor) {
					Object.defineProperty(globalThis, key, descriptor);
				} else {
					Reflect.deleteProperty(globalThis, key);
				}
			}
			process.chdir(originalCwd);
			await rm(projectDir, { recursive: true, force: true });
		});

		async function initialize(manual: boolean) {
			if (!manual) {
				await writeFile(
					join(projectDir, "ploy.yaml"),
					"kind: nextjs\ncache:\n  CACHE: default\n  ALIAS: default\n  OTHER: other\n",
				);
			}
			if (adapter !== "cli-standalone") {
				const db = sqliteModule.initializeDatabases(projectDir);
				const mock = await mockServerModule.startMockServer(
					db,
					{ cache: bindings },
					{},
				);
				vi.stubEnv("PLOY_MOCK_SERVER_URL", `http://localhost:${mock.port}`);
			}
			const init = adapter === "nextjs" ? initNextjs : initCli;
			await init(manual ? { bindings: { cache: bindings } } : undefined);
			return getPloyContext().env as {
				CACHE: CacheBinding;
				ALIAS: CacheBinding;
				OTHER: CacheBinding;
			};
		}

		it.each([false, true])(
			"provides working cache-only bindings (manual: %s)",
			async (manual) => {
				const env = await initialize(manual);
				expect(await env.CACHE.get("missing")).toBeNull();
				await env.CACHE.set("key", "first");
				expect(await env.CACHE.get("key")).toBe("first");
				expect(await env.ALIAS.get("key")).toBe("first");
				expect(await env.OTHER.get("key")).toBeNull();
				await env.CACHE.set("key", "");
				expect(await env.CACHE.get("key")).toBe("");

				const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
				await env.CACHE.set("cooldown", "active", { ttl: 30 });
				now.mockReturnValue(1_029_000);
				expect(await env.CACHE.get("cooldown")).toBe("active");
				now.mockReturnValue(1_030_000);
				expect(await env.CACHE.get("cooldown")).toBeNull();
				expect(await env.CACHE.get("key")).toBe("");
				await env.CACHE.set("cooldown", "restarted", { ttl: 30 });
				await env.CACHE.set("cooldown", "permanent");
				now.mockReturnValue(2_000_000);
				expect(await env.CACHE.get("cooldown")).toBe("permanent");
			},
		);

		it("surfaces service failures instead of treating them as cache misses", async () => {
			const env = await initialize(false);
			vi.stubGlobal(
				"fetch",
				vi.fn(() =>
					Promise.resolve(new Response("unavailable", { status: 503 })),
				),
			);
			await expect(env.CACHE.get("key")).rejects.toThrow(
				"Cache get failed (status 503",
			);
			await expect(env.CACHE.set("key", "value")).rejects.toThrow(
				"Cache set failed (status 503",
			);
			vi.stubGlobal(
				"fetch",
				vi.fn().mockRejectedValue(new Error("connection refused")),
			);
			await expect(env.CACHE.get("key")).rejects.toThrow("connection refused");
		});
	},
);
