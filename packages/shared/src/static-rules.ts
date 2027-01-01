export interface StaticSiteRules {
	/** Exact paths or a directory prefix ending in /*, in declaration order. */
	headers?: Record<string, Record<string, string>>;
	redirects?: { from: string; to: string; status?: 301 | 302 | 307 | 308 }[];
}

// Keep cookies, framing, encoding, cache validators and platform headers under
// the handler's control. These values are copied into the platform manifest.
const CUSTOM_HEADER =
	/^(?:access-control-(?:allow-(?:origin|methods|headers|credentials)|expose-headers|max-age)|cache-control|content-disposition|content-language|content-security-policy(?:-report-only)?|cross-origin-(?:embedder|opener|resource)-policy|link|permissions-policy|referrer-policy|strict-transport-security|x-(?!ploy-|request-id$|accel-|forwarded-)[a-z0-9-]+)$/i;

function isPath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!/\p{Cc}/u.test(value) &&
		/^\/(?!\/)[^?#*\\\s]*$/.test(value) &&
		!value.split("/").some((part) => part === "." || part === "..")
	);
}

export function validateStaticSiteRules({
	headers,
	redirects,
}: StaticSiteRules): void {
	if (headers !== undefined) {
		if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
			throw new Error("assets.headers must map paths to response headers");
		}
		for (const [pattern, fields] of Object.entries(headers)) {
			const path = pattern.endsWith("/*") ? pattern.slice(0, -1) : pattern;
			if (
				!isPath(path) ||
				!fields ||
				typeof fields !== "object" ||
				Array.isArray(fields)
			) {
				throw new Error(`Invalid assets.headers rule for '${pattern}'`);
			}
			for (const [name, value] of Object.entries(fields)) {
				if (
					!CUSTOM_HEADER.test(name) ||
					typeof value !== "string" ||
					/[^\x20-\x7e]/.test(value)
				) {
					throw new Error(
						`Unsupported header or invalid value for '${name}' in assets.headers`,
					);
				}
			}
		}
	}
	if (redirects !== undefined) {
		if (!Array.isArray(redirects)) {
			throw new Error("assets.redirects must be an array");
		}
		const destinations = new Map<string, string>();
		for (const rule of redirects) {
			if (
				!rule ||
				!isPath(rule.from) ||
				!isPath(rule.to) ||
				rule.from === rule.to ||
				destinations.has(rule.from) ||
				(rule.status !== undefined &&
					![301, 302, 307, 308].includes(rule.status))
			) {
				throw new Error(
					"assets.redirects requires unique root-relative 'from' paths, a different root-relative 'to' path and status 301, 302, 307 or 308",
				);
			}
			destinations.set(rule.from, rule.to);
		}
		const checked = new Set<string>();
		for (const source of destinations.keys()) {
			const visited = new Set<string>();
			let path: string | undefined = source;
			while (path && !checked.has(path)) {
				if (visited.has(path)) {
					throw new Error(`Redirect loop at '${path}' in assets.redirects`);
				}
				visited.add(path);
				path = destinations.get(path);
			}
			for (const entry of visited) {
				checked.add(entry);
			}
		}
	}
	if (
		new TextEncoder().encode(JSON.stringify({ headers, redirects }))
			.byteLength > 32_768
	) {
		throw new Error(
			"assets.headers and assets.redirects together exceed 32 KiB",
		);
	}
}

export function applyStaticHeaders(
	response: Response,
	path: string,
	rules: StaticSiteRules,
): Response {
	// A newer deployment may already have the requested file. Never pin a
	// miss, including the contents of a custom error page, under its URL.
	if (response.status === 404) {
		response.headers.set("Cache-Control", "no-store");
	}
	const noStore = response.headers
		.get("Cache-Control")
		?.toLowerCase()
		.includes("no-store");
	for (const [pattern, fields] of Object.entries(rules.headers ?? {})) {
		if (
			path === pattern ||
			(pattern.endsWith("/*") && path.startsWith(pattern.slice(0, -1)))
		) {
			for (const [name, value] of Object.entries(fields)) {
				// Never make a storage error or an old deployment cacheable.
				if (noStore && name.toLowerCase() === "cache-control") {
					continue;
				}
				response.headers.set(name, value);
			}
		}
	}
	return response;
}
