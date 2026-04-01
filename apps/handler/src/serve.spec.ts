import { runInNewContext } from "node:vm";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PLOY_CONTEXT_RUNTIME_CODE } from "./context-runtime.js";

const nextRequestContextSymbol = Symbol.for("@next/request-context");

class FakeAsyncLocalStorage<T> {
	private store: T | undefined;

	public run<TResult>(value: T, handler: () => TResult): TResult {
		const previousStore = this.store;
		this.store = value;
		try {
			return handler();
		} finally {
			this.store = previousStore;
		}
	}

	public getStore(): T | undefined {
		return this.store;
	}
}

function loadPloyContextRuntime(): {
	runWithPloyContext: <TResult>(
		context: {
			ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
		},
		handler: () => TResult,
	) => TResult;
	globalThis: Record<symbol, unknown>;
} {
	const executableSource = PLOY_CONTEXT_RUNTIME_CODE.replace(
		'import { AsyncLocalStorage } from "node:async_hooks";\n',
		"",
	).replaceAll("export function ", "function ");
	const runtimeGlobal: Record<symbol | string, unknown> = {
		AsyncLocalStorage: FakeAsyncLocalStorage,
	};
	runtimeGlobal.globalThis = runtimeGlobal;

	const runtimeExports = runInNewContext(
		`${executableSource}\n({ runWithPloyContext })`,
		runtimeGlobal,
	) as {
		runWithPloyContext: <TResult>(
			context: {
				ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
			},
			handler: () => TResult,
		) => TResult;
	};

	return {
		...runtimeExports,
		globalThis: runtimeGlobal as Record<symbol, unknown>,
	};
}

function loadPloyContextRuntimeWithGlobals(
	runtimeGlobal: Record<symbol | string, unknown>,
): {
	runWithPloyContext: <TResult>(
		context: {
			ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
		},
		handler: () => TResult,
	) => TResult;
	globalThis: Record<symbol, unknown>;
} {
	const executableSource = PLOY_CONTEXT_RUNTIME_CODE.replace(
		'import { AsyncLocalStorage } from "node:async_hooks";\n',
		"",
	).replaceAll("export function ", "function ");
	runtimeGlobal.AsyncLocalStorage = FakeAsyncLocalStorage;
	runtimeGlobal.globalThis = runtimeGlobal;

	const runtimeExports = runInNewContext(
		`${executableSource}\n({ runWithPloyContext })`,
		runtimeGlobal,
	) as {
		runWithPloyContext: <TResult>(
			context: {
				ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
			},
			handler: () => TResult,
		) => TResult;
	};

	return {
		...runtimeExports,
		globalThis: runtimeGlobal as Record<symbol, unknown>,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("PLOY_CONTEXT_RUNTIME_CODE", () => {
	it("lets Next.js initialize request context later and binds waitUntil", () => {
		const { runWithPloyContext, globalThis: runtimeGlobal } =
			loadPloyContextRuntime();
		const waitUntil = vi.fn();
		const requestContext = {
			marker: "next",
			storage: { ready: true },
			get: () => ({ existing: true }),
		};

		expect(runtimeGlobal[nextRequestContextSymbol]).toBeUndefined();
		runtimeGlobal[nextRequestContextSymbol] = requestContext;

		runWithPloyContext({ ctx: { waitUntil } }, () => {
			const nextRequestContext = runtimeGlobal[nextRequestContextSymbol] as
				| {
						marker?: string;
						storage?: { ready: boolean };
						get: () => {
							existing?: boolean;
							waitUntil?: (promise: Promise<unknown>) => void;
						};
				  }
				| undefined;

			expect(nextRequestContext).toBe(requestContext);
			expect(nextRequestContext?.marker).toBe("next");
			expect(nextRequestContext?.storage).toEqual({ ready: true });

			const promise = Promise.resolve();
			const context = nextRequestContext?.get();
			expect(context?.existing).toBe(true);
			context?.waitUntil?.(promise);
			expect(waitUntil).toHaveBeenCalledWith(promise);
		});
	});

	it("preserves an existing request context singleton and binds waitUntil", () => {
		const existingRequestContext = {
			marker: "existing",
			get: () => ({ existing: true }),
		};
		const { runWithPloyContext, globalThis: runtimeGlobal } =
			loadPloyContextRuntimeWithGlobals({
				[nextRequestContextSymbol]: existingRequestContext,
			});

		const receiver = {
			calls: [] as Promise<unknown>[],
			waitUntil(
				this: { calls: Promise<unknown>[] },
				promise: Promise<unknown>,
			) {
				this.calls.push(promise);
			},
		};

		runWithPloyContext({ ctx: receiver }, () => {
			const requestContext = runtimeGlobal[nextRequestContextSymbol] as
				| {
						get: () => {
							existing?: boolean;
							waitUntil?: (promise: Promise<unknown>) => void;
						};
						marker?: string;
				  }
				| undefined;

			expect(requestContext).toBe(existingRequestContext);
			expect(requestContext?.marker).toBe("existing");

			const context = requestContext?.get();
			expect(context?.existing).toBe(true);

			const promise = Promise.resolve();
			context?.waitUntil?.(promise);

			expect(receiver.calls).toEqual([promise]);
		});
	});
});
