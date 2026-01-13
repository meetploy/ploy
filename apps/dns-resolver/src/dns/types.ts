export const DNS_TYPE = {
	A: 1,
	NS: 2,
	CNAME: 5,
	SOA: 6,
	MX: 15,
	TXT: 16,
	AAAA: 28,
	SRV: 33,
	CAA: 257,
} as const;

export const DNS_CLASS = {
	IN: 1,
} as const;

export const DNS_RCODE = {
	NOERROR: 0,
	FORMERR: 1,
	SERVFAIL: 2,
	NXDOMAIN: 3,
	NOTIMP: 4,
	REFUSED: 5,
} as const;

export type DnsType = (typeof DNS_TYPE)[keyof typeof DNS_TYPE];
export type DnsClass = (typeof DNS_CLASS)[keyof typeof DNS_CLASS];
export type DnsRcode = (typeof DNS_RCODE)[keyof typeof DNS_RCODE];

export function typeNumberToString(type: number): string {
	const entries = Object.entries(DNS_TYPE);
	for (const [key, value] of entries) {
		if (value === type) {
			return key.toLowerCase();
		}
	}
	return "unknown";
}

export function typeStringToNumber(type: string): number | undefined {
	const key = type.toUpperCase() as keyof typeof DNS_TYPE;
	return DNS_TYPE[key];
}
