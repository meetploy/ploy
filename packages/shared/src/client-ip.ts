/**
 * Client IP handling shared by the handler and the API.
 *
 * `X-Forwarded-For` is ambiguous: every proxy appends to it and clients can
 * prefill it, so which entry is real depends on the proxy chain. Instead, the
 * platform edge sets one header to exactly the address it observed,
 * overwriting any client-supplied value:
 *
 * - Google load balancer (Gateway HTTPRoute / Ingress BackendConfig):
 *   `X-Ploy-Client-IP: {client_ip_address}`
 * - Caddy: `header_up X-Ploy-Client-IP {remote_host}`
 *
 * Services trust it only when `PLOY_CLIENT_IP_HEADER` names it, because a
 * self-hosted reverse proxy that does not set the header would otherwise let
 * clients choose their own address.
 */

/** The header the Ploy edge sets; the recommended `PLOY_CLIENT_IP_HEADER`. */
export const CLIENT_IP_HEADER = "X-Ploy-Client-IP";

export interface ClientIpEnv {
	PLOY_CLIENT_IP_HEADER?: string;
	[name: string]: string | undefined;
}

interface HeaderSource {
	get: (name: string) => string | null | undefined;
}

const IPV4 =
	/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6 =
	/^[0-9a-f:]+(?:%[0-9a-z]+)?$|^[0-9a-f:]+:(?:\d{1,3}\.){3}\d{1,3}$/i;

/** Structural IPv6 check: hex groups of ≤ 4 digits, at most one `::`. */
function isIpv6Shape(address: string): boolean {
	const [body] = address.split("%", 1);
	const text = body ?? "";
	if (!/[0-9a-f]/i.test(text) || /:::/.test(text)) {
		return false;
	}
	const halves = text.split("::");
	if (halves.length > 2) {
		return false;
	}
	const groups = halves
		.flatMap((half) => (half === "" ? [] : half.split(":")))
		.filter((group) => group !== "");
	const embeddedIpv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(groups.at(-1) ?? "");
	const groupCount = groups.length + (embeddedIpv4 ? 1 : 0);
	const valid = groups.every(
		(group, index) =>
			/^[0-9a-f]{1,4}$/i.test(group) ||
			(embeddedIpv4 && index === groups.length - 1),
	);
	return (
		valid &&
		(halves.length === 2 ? groupCount < 8 : groupCount === 8) &&
		(halves.length === 2 || !text.startsWith(":"))
	);
}

/**
 * A single IPv4 or IPv6 address, or null. Lists, ports and anything else are
 * rejected so a malformed header never becomes a rate-limit key or log value.
 */
export function normalizeClientIp(
	value: string | null | undefined,
): string | null {
	const candidate = value?.trim();
	if (!candidate) {
		return null;
	}
	if (IPV4.test(candidate)) {
		return candidate;
	}
	if (
		candidate.includes(":") &&
		candidate.length <= 45 &&
		IPV6.test(candidate) &&
		isIpv6Shape(candidate)
	) {
		return candidate.toLowerCase();
	}
	return null;
}

/** The trusted client IP header, if this installation configured one. */
export function getTrustedClientIpHeader(
	env: ClientIpEnv | { PLOY_CLIENT_IP_HEADER?: string },
): string | null {
	return env.PLOY_CLIENT_IP_HEADER?.trim() || null;
}

/**
 * The client address of a request that reached a Node service through the
 * edge. With `PLOY_CLIENT_IP_HEADER` set only that header counts; without it
 * the legacy best-effort chain applies (spoofable, kept for self-hosted
 * installations whose proxy does not set a trusted header).
 */
export function getClientIp(
	headers: HeaderSource,
	env: ClientIpEnv,
): string | null {
	const trusted = getTrustedClientIpHeader(env);
	if (trusted) {
		return normalizeClientIp(headers.get(trusted));
	}

	return (
		normalizeClientIp(headers.get("cf-connecting-ip")) ??
		normalizeClientIp(headers.get("x-forwarded-for")?.split(",")[0]) ??
		normalizeClientIp(headers.get("x-real-ip")) ??
		normalizeClientIp(headers.get("x-client-ip"))
	);
}
