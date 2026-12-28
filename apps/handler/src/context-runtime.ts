export const PLOY_CONTEXT_RUNTIME_CODE = `
import { AsyncLocalStorage } from "node:async_hooks";

const PLOY_CONTEXT_SYMBOL = Symbol.for("__ploy-context__");
const NEXT_REQUEST_CONTEXT_SYMBOL = Symbol.for("@next/request-context");
const ployContextALS = new AsyncLocalStorage();

function getBoundWaitUntil() {
	const executionContext = ployContextALS.getStore()?.ctx;
	return typeof executionContext?.waitUntil === "function"
		? executionContext.waitUntil.bind(executionContext)
		: undefined;
}

function getMergedRequestContext(originalGet) {
	const existingContext = originalGet?.() ?? {};
	const waitUntil = getBoundWaitUntil();
	return waitUntil
		? {
				...existingContext,
				waitUntil,
			}
		: existingContext;
}

function wrapRequestContext(requestContext) {
	if (
		!requestContext ||
		typeof requestContext !== "object" ||
		typeof requestContext.get !== "function"
	) {
		return requestContext;
	}

	const originalGet = requestContext.get.bind(requestContext);
	const getRequestContext = function getRequestContext() {
		return getMergedRequestContext(originalGet);
	};

	if (!Object.isFrozen(requestContext)) {
		requestContext.get = getRequestContext;
		return requestContext;
	}

	return {
		...requestContext,
		get: getRequestContext,
	};
}

// Expose via global symbol for cross-module access (used by @meetploy/nextjs)
Object.defineProperty(globalThis, PLOY_CONTEXT_SYMBOL, {
	get() {
		return ployContextALS.getStore();
	},
	configurable: true,
});

const existingRequestContext = globalThis[NEXT_REQUEST_CONTEXT_SYMBOL];

if (existingRequestContext) {
	Object.defineProperty(globalThis, NEXT_REQUEST_CONTEXT_SYMBOL, {
		value: wrapRequestContext(existingRequestContext),
		configurable: true,
		writable: true,
	});
} else if (!(NEXT_REQUEST_CONTEXT_SYMBOL in globalThis)) {
	let requestContextValue;

	Object.defineProperty(globalThis, NEXT_REQUEST_CONTEXT_SYMBOL, {
		get() {
			return requestContextValue;
		},
		set(value) {
			requestContextValue = wrapRequestContext(value);
		},
		configurable: true,
	});
}

export function withDiagnosticContext(service, request) {
	if (!service) return service;
	const correlation = new Headers(request?.headers);
	return { fetch(input, init) {
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		for (const name of ["X-Request-Id", "X-Ploy-Attempt-Id", "X-Trace-Id", "traceparent", "tracestate", "X-Ploy-Request-Logs"]) {
			const value = correlation.get(name);
			if (value) headers.set(name, value);
			else headers.delete(name);
		}
		return service.fetch(input, { ...init, headers });
	} };
}

export function runWithPloyContext(context, handler) {
	return ployContextALS.run(context, handler);
}

export function getPloyWorkflowLogContext() {
	return ployContextALS.getStore()?.workflowLogContext ?? null;
}

export function runWithWorkflowLogContext(workflowLogContext, handler) {
	const currentContext = ployContextALS.getStore() ?? {};
	return ployContextALS.run({ ...currentContext, workflowLogContext }, handler);
}
`;
