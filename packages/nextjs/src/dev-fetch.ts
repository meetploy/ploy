/**
 * Makes fetch() and Request under `next dev` reject the init options that
 * Ploy's runtime rejects, so a call that would fail once deployed fails
 * locally as well. Node accepts `redirect: "error"`; a deployed worker throws
 * a TypeError for it, which code wrapped in try/catch can swallow silently.
 */

export const UNSUPPORTED_REDIRECT_MESSAGE =
	'Invalid redirect value, must be one of "follow" or "manual" ("error" won\'t be implemented since it does not make sense at the edge; use "manual" and check the response status code).';

const INSTALLED = Symbol.for("ploy.dev.fetchRuntimeParity");

interface FetchGlobals {
	fetch: typeof globalThis.fetch;
	Request: typeof globalThis.Request;
	[INSTALLED]?: true;
}

function hasUnsupportedRedirect(init: unknown): boolean {
	if (typeof init !== "object" || init === null) {
		return false;
	}
	const redirect = (init as { redirect?: unknown }).redirect;
	return typeof redirect === "string" && redirect.toLowerCase() === "error";
}

/**
 * Wraps `fetch` and `Request` on `target` (the global scope by default).
 * Idempotent. `new Request(...)` throws synchronously and `fetch(...)`
 * returns a rejected promise, matching the deployed runtime.
 */
export function installFetchRuntimeParity(
	target: FetchGlobals = globalThis as FetchGlobals,
): void {
	if (target[INSTALLED]) {
		return;
	}
	const originalFetch = target.fetch;
	const OriginalRequest = target.Request;

	// A Proxy keeps `instanceof Request`, static members and subclassing
	// (`class NextRequest extends Request`) working for every Request.
	target.Request = new Proxy(OriginalRequest, {
		construct(Ctor, args, newTarget) {
			if (hasUnsupportedRedirect(args[1])) {
				throw new TypeError(UNSUPPORTED_REDIRECT_MESSAGE);
			}
			return Reflect.construct(Ctor, args, newTarget) as object;
		},
	});

	target.fetch = function fetch(
		input: Parameters<typeof globalThis.fetch>[0],
		init?: Parameters<typeof globalThis.fetch>[1],
	): Promise<Response> {
		if (hasUnsupportedRedirect(init)) {
			return Promise.reject(new TypeError(UNSUPPORTED_REDIRECT_MESSAGE));
		}
		return originalFetch.call(globalThis, input, init);
	};

	Object.defineProperty(target, INSTALLED, {
		value: true,
		configurable: true,
	});
}
