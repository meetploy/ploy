export const PLOY_CONTEXT_RUNTIME_CODE = `
import { AsyncLocalStorage } from "node:async_hooks";

const PLOY_CONTEXT_SYMBOL = Symbol.for("__ploy-context__");
const NEXT_REQUEST_CONTEXT_SYMBOL = Symbol.for("@next/request-context");
const ployContextALS = new AsyncLocalStorage();

// Expose via global symbol for cross-module access (used by @meetploy/nextjs)
Object.defineProperty(globalThis, PLOY_CONTEXT_SYMBOL, {
	get() {
		return ployContextALS.getStore();
	},
	configurable: true,
});

Object.defineProperty(globalThis, NEXT_REQUEST_CONTEXT_SYMBOL, {
	value: {
		get() {
			return {
				waitUntil: ployContextALS.getStore()?.ctx?.waitUntil,
			};
		},
	},
	configurable: true,
});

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
