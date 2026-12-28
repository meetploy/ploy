/**
 * Client IP resolution for the edge handler. The runtime reports the socket
 * peer, which can carry a port and, behind the ingress proxy, is the proxy
 * itself. Only a peer inside an explicitly configured proxy range may vouch
 * for the visitor through `X-Real-IP` (which that proxy overwrites); there is
 * no implicit trust of private ranges and `X-Forwarded-For` is never read.
 */

type ParsedIp =
	| { version: 4; bytes: number[] }
	| { version: 6; words: number[] };

function parseIpv4(value: string): number[] | null {
	const parts = value.split(".");
	if (parts.length !== 4) {
		return null;
	}
	const bytes: number[] = [];
	for (const part of parts) {
		if (!/^(0|[1-9]\d{0,2})$/.test(part)) {
			return null;
		}
		const byte = Number(part);
		if (byte > 255) {
			return null;
		}
		bytes.push(byte);
	}
	return bytes;
}

function parseIpv6(value: string): number[] | null {
	if (!/^[0-9a-fA-F:.]+$/.test(value) || value.length > 45) {
		return null;
	}
	const halves = value.split("::");
	if (halves.length > 2) {
		return null;
	}
	const toWords = (part: string): number[] | null => {
		if (part === "") {
			return [];
		}
		const words: number[] = [];
		const groups = part.split(":");
		for (let i = 0; i < groups.length; i++) {
			const group = groups[i];
			if (i === groups.length - 1 && group.includes(".")) {
				const v4 = parseIpv4(group);
				if (!v4) {
					return null;
				}
				words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
			} else if (/^[0-9a-fA-F]{1,4}$/.test(group)) {
				words.push(parseInt(group, 16));
			} else {
				return null;
			}
		}
		return words;
	};
	const head = toWords(halves[0]);
	const tail = halves.length === 2 ? toWords(halves[1]) : [];
	if (!head || !tail) {
		return null;
	}
	if (halves.length === 1) {
		return head.length === 8 ? head : null;
	}
	const missing = 8 - head.length - tail.length;
	if (missing < 1) {
		return null;
	}
	return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function parseIp(value: string): ParsedIp | null {
	const v4 = parseIpv4(value);
	if (v4) {
		return { version: 4, bytes: v4 };
	}
	const words = parseIpv6(value);
	if (!words) {
		return null;
	}
	// IPv4-mapped IPv6 (::ffff:a.b.c.d) is the IPv4 address.
	if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
		return {
			version: 4,
			bytes: [words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255],
		};
	}
	return { version: 6, words };
}

function formatIp(ip: ParsedIp): string {
	if (ip.version === 4) {
		return ip.bytes.join(".");
	}
	// RFC 5952: compress the longest run (2+) of zero words, lowercase hex.
	let bestStart = -1;
	let bestLength = 1;
	for (let i = 0; i < 8; ) {
		if (ip.words[i] !== 0) {
			i++;
			continue;
		}
		let j = i;
		while (j < 8 && ip.words[j] === 0) {
			j++;
		}
		if (j - i > bestLength) {
			bestStart = i;
			bestLength = j - i;
		}
		i = j;
	}
	const hex = ip.words.map((word) => word.toString(16));
	if (bestStart === -1) {
		return hex.join(":");
	}
	return `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLength).join(":")}`;
}

/** A single bare IP address in canonical form, or null. No ports or zones. */
export function canonicalIp(value: string | null | undefined): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const parsed = parseIp(value.trim());
	return parsed ? formatIp(parsed) : null;
}

/**
 * The rate-limit bucket of a client address: IPv4 (including IPv4-mapped
 * IPv6) as the address itself, any other IPv6 address as its /64, e.g.
 * `2001:db8:1:2::/64`. A subscriber is usually assigned a whole /64 and can
 * rotate through it at will, so keying on the full address would hand out a
 * fresh bucket per request. Null for anything that is not one address.
 *
 * Use it for every per-client-IP limiter key (Ploy Auth `*PerIp` rules and
 * auth email limits, platform sign-up backoff). Keep the exact address where
 * the address itself matters: human-challenge verification, abuse lookups,
 * hook and audit `ip` fields, and web analytics visitor identity.
 */
export function clientIpRateLimitKey(
	value: string | null | undefined,
): string | null {
	const parsed = typeof value === "string" ? parseIp(value.trim()) : null;
	if (!parsed) {
		return null;
	}
	if (parsed.version === 4) {
		return formatIp(parsed);
	}
	const network = [...parsed.words.slice(0, 4), 0, 0, 0, 0];
	return `${formatIp({ version: 6, words: network })}/64`;
}

/**
 * The runtime's socket peer (`cf.clientIp`), which may be `a.b.c.d:port`,
 * `[v6]:port` or a bare address, in canonical form. Anything else is null.
 */
export function canonicalPeerIp(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 64) {
		return null;
	}
	const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(value);
	if (bracketed) {
		return canonicalIp(bracketed[1]);
	}
	const v4WithPort = /^([\d.]+):(\d{1,5})$/.exec(value);
	if (v4WithPort) {
		return parseIpv4(v4WithPort[1]) ? canonicalIp(v4WithPort[1]) : null;
	}
	return canonicalIp(value);
}

interface Cidr {
	ip: ParsedIp;
	prefix: number;
}

/** Parse a comma or whitespace separated CIDR list; invalid entries throw. */
export function parseCidrList(value: string | null | undefined): Cidr[] {
	const cidrs: Cidr[] = [];
	for (const entry of (value ?? "").split(/[\s,]+/)) {
		if (!entry) {
			continue;
		}
		const [address, prefixText, extra] = entry.split("/");
		const ip = address ? parseIp(address) : null;
		const max = ip?.version === 4 ? 32 : 128;
		const prefix = prefixText === undefined ? max : Number(prefixText);
		if (
			!ip ||
			extra !== undefined ||
			(prefixText !== undefined && !/^\d{1,3}$/.test(prefixText)) ||
			prefix > max
		) {
			throw new Error(`Invalid CIDR: ${entry}`);
		}
		cidrs.push({ ip, prefix });
	}
	return cidrs;
}

function bits(ip: ParsedIp): number[] {
	return ip.version === 4
		? ip.bytes
		: ip.words.flatMap((word) => [word >> 8, word & 255]);
}

export function ipInCidrs(ip: string, cidrs: readonly Cidr[]): boolean {
	const parsed = parseIp(ip);
	if (!parsed) {
		return false;
	}
	const address = bits(parsed);
	return cidrs.some((cidr) => {
		if (cidr.ip.version !== parsed.version) {
			return false;
		}
		const network = bits(cidr.ip);
		for (let bit = 0; bit < cidr.prefix; bit++) {
			const index = bit >> 3;
			const mask = 0x80 >> (bit & 7);
			if ((address[index] & mask) !== (network[index] & mask)) {
				return false;
			}
		}
		return true;
	});
}

/**
 * The visitor's IP: the socket peer, unless that peer is a configured trusted
 * proxy, in which case its `X-Real-IP` (exactly one canonical address) is
 * used. A trusted proxy without a valid header yields null: falling back to
 * the proxy's own address would merge every visitor behind it.
 */
export function resolveTrustedClientIp(
	peer: unknown,
	realIpHeader: string | null,
	trustedProxies: readonly Cidr[],
): string | null {
	const peerIp = canonicalPeerIp(peer);
	if (!peerIp) {
		return null;
	}
	if (trustedProxies.length === 0 || !ipInCidrs(peerIp, trustedProxies)) {
		return peerIp;
	}
	if (realIpHeader === null || realIpHeader !== realIpHeader.trim()) {
		return null;
	}
	return canonicalIp(realIpHeader);
}

/*
 * Trusted client IP header for the handler and the API.
 *
 * `X-Forwarded-For` is ambiguous: every proxy appends to it and clients can
 * prefill it, so which entry is real depends on the proxy chain. Instead, the
 * platform edge sets one header to exactly the address it observed,
 * overwriting any client-supplied value:
 *
 * - Google load balancer (Gateway HTTPRoute / Ingress BackendConfig):
 *   `X-Ploy-Client-IP: {client_ip_address}`
 * - Caddy: `header_up X-Ploy-Client-IP {client_ip}`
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

/**
 * A single IPv4 or IPv6 address in canonical form, or null. Lists, ports and
 * anything else are rejected so a malformed header never becomes a rate-limit
 * key or log value.
 */
export function normalizeClientIp(
	value: string | null | undefined,
): string | null {
	return canonicalIp(value);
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
