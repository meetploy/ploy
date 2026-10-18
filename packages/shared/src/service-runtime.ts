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

export function initializeService(service, baseUrl) {
	return {
		async fetch(input, init) {
			const url = __ployServiceUrl(input, baseUrl);
			const base = input instanceof Request ? new Request(url, input) : new Request(url, init);
			const request = input instanceof Request && init ? new Request(base, init) : base;
			return await service.fetch(request);
		},
	};
}
`;
