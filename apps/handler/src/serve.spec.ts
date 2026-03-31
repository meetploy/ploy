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

afterEach(() => {
	vi.restoreAllMocks();
});

describe("PLOY_CONTEXT_RUNTIME_CODE", () => {
	it("exposes Next.js request context backed by workerd waitUntil", () => {
		const { runWithPloyContext, globalThis: runtimeGlobal } =
			loadPloyContextRuntime();
		const waitUntil = vi.fn();

		runWithPloyContext({ ctx: { waitUntil } }, () => {
			const requestContext = runtimeGlobal[nextRequestContextSymbol] as
				| {
						get: () => {
							waitUntil?: (promise: Promise<unknown>) => void;
						};
				  }
				| undefined;

			expect(requestContext).toBeDefined();
			expect(requestContext?.get().waitUntil).toBe(waitUntil);
		});
	});
});
