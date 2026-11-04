/**
 * Runtime injected as env.<binding> for service bindings — a facade over a
 * private fetcher that reaches another Ploy deployment internally.
 *
 * Only `fetch` is exposed: the fetcher itself is a platform capability pinned
 * to one target deployment and must never reach customer code directly.
 * Relative URLs resolve against the target's base URL, so
 * `env.API.fetch("/users")` works. Shared verbatim by the emulator (virtual
 * module) and the production handler (workerd module).
 */
export const SERVICE_RUNTIME_CODE = `
function __ployServiceUrl(input, baseUrl) {
	if (typeof input === "string") {
		return new URL(input, baseUrl).toString();
	}
	if (input instanceof URL) {
		return new URL(input.toString(), baseUrl).toString();
	}
	if (input && typeof input.url === "string") {
		return new URL(input.url, baseUrl).toString();
	}
	throw new TypeError("Service binding fetch() expects a URL, string or Request");
}

const __ployServiceTraceHeaders = ["X-Trace-Id", "traceparent", "tracestate"];

export function initializeService(service, baseUrl, options = {}) {
	if (!service) {
		return {
			async fetch() {
				return new Response(
					"Service binding " + options.name + " has no deployment to call. The target project must be active, in this organization, and deployed.\\n",
					{ status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } },
				);
			},
		};
	}
	return {
		async fetch(input, init) {
			const url = __ployServiceUrl(input, baseUrl);
			const base = input instanceof Request ? new Request(url, input) : new Request(url, init);
			const request = input instanceof Request && init ? new Request(base, init) : base;
			// The call is a new request of the target: it gets its own request ID
			// and platform headers, and carries only the caller's trace context.
			const headers = new Headers(request.headers);
			for (const name of Array.from(headers.keys())) {
				if (name.startsWith("x-ploy-") || name === "x-request-id") headers.delete(name);
			}
			const context = options.context?.headers;
			for (const name of __ployServiceTraceHeaders) {
				const value = context?.get(name);
				if (value && !headers.has(name)) headers.set(name, value);
			}
			// The call is one hop deeper than the invocation making it, so the
			// platform can refuse a binding cycle.
			const depth = context?.get("X-Ploy-Trusted-Internal") === "true"
				? context.get("X-Ploy-Service-Depth")
				: null;
			if (depth) headers.set("X-Ploy-Service-Depth", depth);
			return await service.fetch(new Request(request, { headers }));
		},
	};
}
`;
