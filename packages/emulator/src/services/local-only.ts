import { getConnInfo } from "@hono/node-server/conninfo";

import type { MiddlewareHandler } from "hono";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopbackAddress(address: string | undefined): boolean {
	if (!address) {
		return false;
	}
	const ipv4 = address.startsWith("::ffff:") ? address.slice(7) : address;
	return ipv4.startsWith("127.") || address === "::1";
}

export function isLoopbackHostname(hostname: string): boolean {
	const lower = hostname.toLowerCase();
	return LOOPBACK_HOSTNAMES.has(lower) || lower.endsWith(".localhost");
}

/**
 * Workers address the mock server by a service name such as `mock`; a DNS
 * rebinding page can only use a registered, dotted domain.
 */
function isLocalHostHeader(hostname: string): boolean {
	return (
		isLoopbackHostname(hostname) ||
		/^127(?:\.\d{1,3}){3}$/.test(hostname) ||
		/^[a-z0-9-]+$/i.test(hostname)
	);
}

function hostnameOf(hostHeader: string): string {
	return hostHeader.startsWith("[")
		? hostHeader.slice(0, hostHeader.indexOf("]") + 1)
		: (hostHeader.split(":")[0] ?? "");
}

/**
 * The mock server runs SQL, launches Docker containers and hands out dev
 * credentials without authentication, so only this machine may call it: the
 * peer must be a loopback address, and neither a public domain (DNS
 * rebinding) nor another site (cross-site requests from a browser) may
 * address it. `allowRemote` is for a developer who chose a non-local host.
 */
export function localOnly({
	allowRemote = false,
}: { allowRemote?: boolean } = {}): MiddlewareHandler {
	return async (c, next) => {
		if (allowRemote) {
			await next();
			return undefined;
		}
		const remoteAddress = getConnInfo(c).remote.address;
		const host = c.req.header("host");
		const origin = c.req.header("origin");
		let originAllowed = true;
		if (origin) {
			try {
				originAllowed = isLoopbackHostname(new URL(origin).hostname);
			} catch {
				originAllowed = false;
			}
		}
		if (
			!isLoopbackAddress(remoteAddress) ||
			(host !== undefined && !isLocalHostHeader(hostnameOf(host))) ||
			!originAllowed
		) {
			return c.text(
				"Forbidden: the Ploy dev server only accepts local requests",
				403,
			);
		}
		await next();
		return undefined;
	};
}
