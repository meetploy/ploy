import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getPloyContext } from "./context.js";
import { initPloyForDev } from "./dev.js";

import type { StateBinding } from "@meetploy/types";

describe("initPloyForDev state bindings", () => {
	const ployContextKey = "__PLOY_DEV_CONTEXT__";
	const ployInitializedKey = "__PLOY_DEV_INITIALIZED__";
	const ployContextSymbol = Symbol.for("__ploy-context__");
	const nextRequestContextSymbol = Symbol.for("@next/request-context");
	const originalFetch = globalThis.fetch;
	const originalNodeEnv = process.env.NODE_ENV;
	const originalMockServerUrl = process.env.PLOY_MOCK_SERVER_URL;
	const originalContext = (globalThis as Record<string, unknown>)[
		ployContextKey
	];
	const originalInitialized = (globalThis as Record<string, unknown>)[
		ployInitializedKey
	];
	const originalNextRequestContext = (globalThis as Record<symbol, unknown>)[
		nextRequestContextSymbol
	];

	beforeEach(() => {
		Reflect.deleteProperty(
			globalThis as Record<string, unknown>,
			ployContextKey,
		);
		Reflect.deleteProperty(
			globalThis as Record<string, unknown>,
			ployInitializedKey,
		);
		Reflect.deleteProperty(
			globalThis as Record<symbol, unknown>,
			ployContextSymbol,
		);
		Reflect.deleteProperty(
			globalThis as Record<symbol, unknown>,
			nextRequestContextSymbol,
		);
		process.env.NODE_ENV = "development";
		process.env.PLOY_MOCK_SERVER_URL = "https://mock";
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		if (originalNodeEnv === undefined) {
			delete process.env.NODE_ENV;
		} else {
			process.env.NODE_ENV = originalNodeEnv;
		}
		if (originalMockServerUrl === undefined) {
			delete process.env.PLOY_MOCK_SERVER_URL;
		} else {
			process.env.PLOY_MOCK_SERVER_URL = originalMockServerUrl;
		}

		if (originalContext === undefined) {
			Reflect.deleteProperty(
				globalThis as Record<string, unknown>,
				ployContextKey,
			);
		} else {
			(globalThis as Record<string, unknown>)[ployContextKey] = originalContext;
		}

		if (originalInitialized === undefined) {
			Reflect.deleteProperty(
				globalThis as Record<string, unknown>,
				ployInitializedKey,
			);
		} else {
			(globalThis as Record<string, unknown>)[ployInitializedKey] =
				originalInitialized;
		}
		Reflect.deleteProperty(
			globalThis as Record<symbol, unknown>,
			ployContextSymbol,
		);
		if (originalNextRequestContext === undefined) {
			Reflect.deleteProperty(
				globalThis as Record<symbol, unknown>,
				nextRequestContextSymbol,
			);
		} else {
			(globalThis as Record<symbol, unknown>)[nextRequestContextSymbol] =
				originalNextRequestContext;
		}
	});

	it("injects KV-compatible state bindings in local Next.js dev", async () => {
		const store = new Map<
			string,
			{ value: string; encoding: string; metadata: unknown | null }
		>();

		globalThis.fetch = (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const rawBody = typeof init?.body === "string" ? init.body : "";
			const body = rawBody
				? (JSON.parse(rawBody) as {
						key?: string;
						value?: string;
						encoding?: string;
						metadata?: unknown;
					})
				: {};

			if (url.endsWith("/state/set")) {
				store.set(String(body.key), {
					value: String(body.value),
					encoding: String(body.encoding ?? "text"),
					metadata: body.metadata ?? null,
				});
				return Promise.resolve(new Response(JSON.stringify({ success: true })));
			}

			if (url.endsWith("/state/get")) {
				const entry = store.get(String(body.key));
				return Promise.resolve(
					new Response(
						JSON.stringify({
							value: entry?.value ?? null,
							encoding: entry?.encoding ?? "text",
						}),
					),
				);
			}

			if (url.endsWith("/state/get-with-metadata")) {
				const entry = store.get(String(body.key));
				return Promise.resolve(
					new Response(
						JSON.stringify({
							value: entry?.value ?? null,
							encoding: entry?.encoding ?? "text",
							metadata: entry?.metadata ?? null,
						}),
					),
				);
			}

			if (url.endsWith("/state/list")) {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							keys: Array.from(store.keys()).map((name) => ({ name })),
							list_complete: true,
						}),
					),
				);
			}

			if (url.endsWith("/state/delete")) {
				store.delete(String(body.key));
				return Promise.resolve(new Response(JSON.stringify({ success: true })));
			}

			if (url.endsWith("/state/update")) {
				return Promise.resolve(new Response(JSON.stringify({ success: true })));
			}

			throw new Error(`Unexpected fetch to ${url}`);
		};

		await initPloyForDev({
			bindings: {
				state: {
					STATE: "default",
				},
			},
		});

		const { env } = getPloyContext() as {
			env: { STATE: StateBinding<{ version: number }> };
		};
		await env.STATE.put("settings", JSON.stringify({ theme: "dark" }), {
			metadata: { version: 1 },
		});

		const value = await env.STATE.get<{ theme: string }>("settings", "json");
		expect(value).toEqual({ theme: "dark" });

		const withMetadata = await env.STATE.getWithMetadata<{ theme: string }>(
			"settings",
			{ type: "json" },
		);
		expect(withMetadata).toEqual({
			value: { theme: "dark" },
			metadata: { version: 1 },
		});

		const listed = await env.STATE.list();
		expect(listed.keys).toEqual([{ name: "settings" }]);
	});

	it("reuses the active Next.js request context waitUntil hook", async () => {
		const waitUntil = vi.fn();
		(globalThis as Record<symbol, unknown>)[nextRequestContextSymbol] = {
			get: () => ({ waitUntil }),
		};

		globalThis.fetch = () => {
			throw new Error("Unexpected fetch");
		};

		await initPloyForDev({
			bindings: {},
		});

		const { ctx } = getPloyContext();
		expect(ctx).toBeDefined();

		const promise = Promise.resolve();
		ctx?.waitUntil(promise);

		expect(waitUntil).toHaveBeenCalledOnce();
		expect(waitUntil).toHaveBeenCalledWith(promise);
	});
});
