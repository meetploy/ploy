import { sesRegion } from "@/config.js";

export type EmailDnsRecordPurpose =
	| "dkim"
	| "mail_from_mx"
	| "mail_from_spf"
	| "dmarc"
	| "inbound_mx";

export interface EmailDnsRecord {
	purpose: EmailDnsRecordPurpose;
	type: "CNAME" | "MX" | "TXT";
	/** Fully qualified name, without a trailing dot. */
	name: string;
	value: string;
	priority: number | null;
	/** Recommended but not required for the domain to verify. */
	optional: boolean;
}

/** DMARC published for a custom domain that has none: monitoring only. */
export const SUGGESTED_DMARC = "v=DMARC1; p=none;";

/** Mail server that accepts the domain's inbound email. */
export function inboundMailServer(): string {
	return `inbound-smtp.${sesRegion()}.amazonaws.com`;
}

export function emailDomainRecords(input: {
	domain: string;
	dkimTokens: string[];
	mailFromDomain: string | null;
	includeDmarc: boolean;
	/** Adds the MX record that routes the domain's mail to Ploy Email. */
	receiving: boolean;
}): EmailDnsRecord[] {
	const records: EmailDnsRecord[] = input.dkimTokens.map((token) => ({
		purpose: "dkim",
		type: "CNAME",
		name: `${token}._domainkey.${input.domain}`,
		value: `${token}.dkim.amazonses.com`,
		priority: null,
		optional: false,
	}));

	if (input.mailFromDomain) {
		records.push(
			{
				purpose: "mail_from_mx",
				type: "MX",
				name: input.mailFromDomain,
				value: `feedback-smtp.${sesRegion()}.amazonses.com`,
				priority: 10,
				optional: false,
			},
			{
				purpose: "mail_from_spf",
				type: "TXT",
				name: input.mailFromDomain,
				value: "v=spf1 include:amazonses.com -all",
				priority: null,
				optional: false,
			},
		);
	}

	if (input.receiving) {
		records.push({
			purpose: "inbound_mx",
			type: "MX",
			name: input.domain,
			value: inboundMailServer(),
			priority: 10,
			optional: false,
		});
	}

	if (input.includeDmarc) {
		records.push({
			purpose: "dmarc",
			type: "TXT",
			name: `_dmarc.${input.domain}`,
			value: SUGGESTED_DMARC,
			priority: null,
			optional: true,
		});
	}

	return records;
}
