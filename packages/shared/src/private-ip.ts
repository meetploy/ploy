/**
 * IPv4 ranges that must never be reached from a server-side request whose
 * target is user-controlled: private, loopback, link-local (including the
 * cloud metadata address 169.254.169.254), CGNAT, benchmarking, documentation,
 * multicast and reserved space.
 */
const NON_PUBLIC_IPV4_RANGES: [string, number][] = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
];

function parseIpv4(ip: string): number | null {
	const parts = ip.split(".");
	if (parts.length !== 4) {
		return null;
	}
	let value = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) {
			return null;
		}
		const octet = Number(part);
		if (octet > 255) {
			return null;
		}
		value = value * 256 + octet;
	}
	return value;
}

function isNonPublicIpv4(value: number): boolean {
	return NON_PUBLIC_IPV4_RANGES.some(([base, bits]) => {
		const baseValue = parseIpv4(base) ?? 0;
		const size = 2 ** (32 - bits);
		return value >= baseValue && value < baseValue + size;
	});
}

function parseIpv6(ip: string): number[] | null {
	let address = ip.toLowerCase();
	if (address.startsWith("[") && address.endsWith("]")) {
		address = address.slice(1, -1);
	}
	if (address.includes("%")) {
		return null;
	}

	const lastColon = address.lastIndexOf(":");
	const tail = address.slice(lastColon + 1);
	if (tail.includes(".")) {
		const v4 = parseIpv4(tail);
		if (v4 === null) {
			return null;
		}
		const high = Math.floor(v4 / 65536).toString(16);
		const low = (v4 % 65536).toString(16);
		address = `${address.slice(0, lastColon + 1)}${high}:${low}`;
	}

	const halves = address.split("::");
	if (halves.length > 2) {
		return null;
	}
	const head = halves[0] ? halves[0].split(":") : [];
	const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	if (halves.length === 1 && head.length !== 8) {
		return null;
	}
	if (halves.length === 2 && head.length + rest.length > 7) {
		return null;
	}

	const groups = [
		...head,
		...Array<string>(8 - head.length - rest.length).fill("0"),
		...rest,
	];
	const hextets: number[] = [];
	for (const group of groups) {
		if (!/^[0-9a-f]{1,4}$/.test(group)) {
			return null;
		}
		hextets.push(parseInt(group, 16));
	}
	return hextets;
}

function embeddedIpv4(high: number, low: number): number {
	return high * 65536 + low;
}

function isNonPublicIpv6(h: number[]): boolean {
	const [h0, h1, h2, h3, h4, h5, h6, h7] = h;

	// ::/96 covers the unspecified address, loopback and IPv4-compatible space.
	if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
		return true;
	}
	// IPv4-mapped (::ffff:0:0/96)
	if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0) {
		return h5 !== 0xffff || isNonPublicIpv4(embeddedIpv4(h6, h7));
	}
	// NAT64 (64:ff9b::/96 well-known, 64:ff9b:1::/48 local-use)
	if (h0 === 0x64 && h1 === 0xff9b) {
		return h2 !== 0 || isNonPublicIpv4(embeddedIpv4(h6, h7));
	}
	// 6to4 (2002::/16) embeds an IPv4 address in the next 32 bits.
	if (h0 === 0x2002) {
		return isNonPublicIpv4(embeddedIpv4(h1, h2));
	}
	return (
		(h0 === 0x100 && h1 === 0 && h2 === 0 && h3 === 0) || // discard-only
		(h0 === 0x2001 && h1 === 0) || // Teredo tunnels
		(h0 === 0x2001 && h1 === 0xdb8) || // documentation
		(h0 & 0xfe00) === 0xfc00 || // unique local (incl. fd00:ec2::254 metadata)
		(h0 & 0xffc0) === 0xfe80 || // link-local
		(h0 & 0xffc0) === 0xfec0 || // deprecated site-local
		(h0 & 0xff00) === 0xff00 // multicast
	);
}

/**
 * Whether an IP address literal must not be contacted by server-side code
 * acting on user-controlled input. Fails closed: anything that does not parse
 * as an IPv4 or IPv6 address counts as non-public.
 */
export function isPrivateIpAddress(ip: string): boolean {
	const v4 = parseIpv4(ip);
	if (v4 !== null) {
		return isNonPublicIpv4(v4);
	}
	const v6 = parseIpv6(ip);
	if (v6 !== null) {
		return isNonPublicIpv6(v6);
	}
	return true;
}
