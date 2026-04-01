export const PLOY_CONTEXT_RUNTIME_CODE = `
import { AsyncLocalStorage } from "node:async_hooks";

const PLOY_CONTEXT_SYMBOL = Symbol.for("__ploy-context__");
const NEXT_REQUEST_CONTEXT_SYMBOL = Symbol.for("@next/request-context");
const ployContextALS = new AsyncLocalStorage();
const existingRequestContextDescriptor = Object.getOwnPropertyDescriptor(
	globalThis,
	NEXT_REQUEST_CONTEXT_SYMBOL,
);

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

// Expose via global symbol for cross-module access (used by @meetploy/nextjs)
Object.defineProperty(globalThis, PLOY_CONTEXT_SYMBOL, {
	get() {
		return ployContextALS.getStore();
	},
	configurable: true,
});

const existingRequestContext = globalThis[NEXT_REQUEST_CONTEXT_SYMBOL];

if (
	existingRequestContext &&
	typeof existingRequestContext === "object" &&
	typeof existingRequestContext.get === "function"
) {
	const originalGet = existingRequestContext.get.bind(existingRequestContext);
	const getRequestContext = function getRequestContext() {
		return getMergedRequestContext(originalGet);
	};

	if (!Object.isFrozen(existingRequestContext)) {
		existingRequestContext.get = getRequestContext;
	} else if (existingRequestContextDescriptor?.configurable) {
		Object.defineProperty(globalThis, NEXT_REQUEST_CONTEXT_SYMBOL, {
			value: {
				...existingRequestContext,
				get: getRequestContext,
			},
			configurable: true,
		});
	}
} else if (!(NEXT_REQUEST_CONTEXT_SYMBOL in globalThis)) {
	Object.defineProperty(globalThis, NEXT_REQUEST_CONTEXT_SYMBOL, {
		value: {
			get() {
				return getMergedRequestContext();
			},
		},
		configurable: true,
	});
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
