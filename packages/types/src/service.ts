/**
 * Binding to another Ploy deployment in the same organization. Requests are
 * routed internally by the platform and never traverse the public internet.
 *
 * Relative URLs resolve against the target deployment, so both
 * `env.API.fetch("/users")` and `env.API.fetch(request)` work.
 */
export interface ServiceBinding {
	fetch: (
		input: Request | URL | string,
		init?: RequestInit,
	) => Promise<Response>;
}
