import {
	DNS_CLASS,
	DNS_RCODE,
	DNS_TYPE,
	typeNumberToString,
} from "@/dns/types.js";

import { logger } from "@meetploy/logger";

import {
	getCachedResponse,
	setCachedResponse,
	type DnsAnswer,
} from "./cache.js";
import { flattenCname } from "./cname-flattener.js";
import {
	autoVerifyDomain,
	lookupDnsRecords,
	lookupOrganizationDomain,
} from "./lookup.js";

import type { DnsPacket, DnsAnswer as Dns2Answer } from "dns2";

// Get configured domain (from CUSTOM_DOMAIN env var)
const CUSTOM_DOMAIN = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";

// DNS resolver IP addresses - all NS hostnames resolve to these
const DNS_RESOLVER_IPV4 = process.env.DNS_RESOLVER_IPV4 ?? "127.0.0.1";
const DNS_RESOLVER_IPV6 = process.env.DNS_RESOLVER_IPV6 ?? "::1";

// Check if query is for a Ploy nameserver hostname (e.g., ada.ns.ploy.io)
function isPloyNameserverQuery(name: string): boolean {
	const normalizedName = name.toLowerCase();
	// Match pattern: *.ns.<CUSTOM_DOMAIN>
	const pattern = new RegExp(
		`^[a-z]+\\.ns\\.${CUSTOM_DOMAIN.replace(/\./g, "\\.")}\\.?$`,
		"i",
	);
	return pattern.test(normalizedName);
}

export async function resolveDnsQuery(
	request: DnsPacket,
	createResponse: (request: DnsPacket) => DnsPacket,
): Promise<DnsPacket> {
	const response = createResponse(request);
	const question = request.questions?.[0];

	if (!question) {
		response.header.rcode = DNS_RCODE.FORMERR;
		return response;
	}

	const { name, type } = question;
	const normalizedName = name.toLowerCase().replace(/\.$/, "");

	logger.debug("DNS query received", { name: normalizedName, type });

	// Handle queries for Ploy nameserver hostnames (e.g., ada.ns.ploy.io)
	if (isPloyNameserverQuery(normalizedName)) {
		return handleNameserverQuery(response, normalizedName, type);
	}

	// Parse domain to find apex
	const parts = normalizedName.split(".");
	let apexDomain: string | null = null;
	let subdomain = "@";
	let orgDomainId: string | null = null;
	let assignedNameservers: string[] | null = null;
	let needsAutoVerify = false;

	// Try to find matching organization domain (longest match first)
	for (let i = 0; i < parts.length - 1; i++) {
		const testApex = parts.slice(i).join(".");
		const orgDomain = await lookupOrganizationDomain(testApex);

		if (orgDomain && orgDomain.dnsManagementMode === "ploy_managed") {
			apexDomain = testApex;
			orgDomainId = orgDomain.id;
			subdomain = i === 0 ? "@" : parts.slice(0, i).join(".");
			assignedNameservers = orgDomain.assignedNameservers ?? null;

			// If traffic arrives but domain is not yet verified, trigger auto-verification
			if (!orgDomain.nsVerified) {
				needsAutoVerify = true;
			}
			break;
		}
	}

	if (!apexDomain || !orgDomainId) {
		// Domain not managed by Ploy
		logger.debug("Domain not managed by Ploy", { name: normalizedName });
		response.header.rcode = DNS_RCODE.REFUSED;
		return response;
	}

	// Auto-verify domain if needed (fire-and-forget, doesn't block response)
	if (needsAutoVerify) {
		autoVerifyDomain(orgDomainId, apexDomain);
	}

	// Handle NS queries for the apex domain - return assigned nameservers
	if (
		type === DNS_TYPE.NS &&
		subdomain === "@" &&
		assignedNameservers &&
		assignedNameservers.length > 0
	) {
		const nsAnswers: DnsAnswer[] = assignedNameservers.map((ns) => ({
			name: normalizedName,
			type: DNS_TYPE.NS,
			class: DNS_CLASS.IN,
			ttl: 86400,
			data: { domain: ns },
		}));
		response.answers = nsAnswers as Dns2Answer[];
		return response;
	}

	// Check cache
	const cacheKey = `${normalizedName}:${String(type)}`;
	const cached = await getCachedResponse(cacheKey);
	if (cached) {
		logger.debug("Returning cached DNS response", { cacheKey });
		response.answers = cached as Dns2Answer[];
		return response;
	}

	// Convert DNS type number to string for database lookup
	const typeStr = typeNumberToString(type);
	const records = await lookupDnsRecords(orgDomainId, subdomain, typeStr);

	if (records.length === 0) {
		// Check if there are any records for this name (to differentiate NXDOMAIN vs NOERROR with no data)
		const anyRecords = await lookupDnsRecords(orgDomainId, subdomain, "a");
		const anyAAAA = await lookupDnsRecords(orgDomainId, subdomain, "aaaa");
		const anyCNAME = await lookupDnsRecords(orgDomainId, subdomain, "cname");

		if (
			anyRecords.length === 0 &&
			anyAAAA.length === 0 &&
			anyCNAME.length === 0
		) {
			response.header.rcode = DNS_RCODE.NXDOMAIN;
		}
		// Otherwise NOERROR with empty answers
		return response;
	}

	const answers: DnsAnswer[] = [];

	for (const record of records) {
		// Handle CNAME flattening at apex
		if (
			record.type === "cname" &&
			record.flattenCname &&
			subdomain === "@" &&
			(type === DNS_TYPE.A || type === DNS_TYPE.AAAA)
		) {
			const flattened = await flattenCname(
				normalizedName,
				record.content,
				type,
			);
			for (const flat of flattened) {
				answers.push({
					name: normalizedName,
					type: flat.type,
					class: flat.class,
					ttl: flat.ttl,
					data: { address: flat.address },
				});
			}
		} else {
			// Convert record to DNS answer
			const answer = convertRecordToAnswer(normalizedName, record, type);
			if (answer) {
				answers.push(answer);
			}
		}
	}

	// Cache response
	if (answers.length > 0) {
		const minTtl = Math.min(...answers.map((a) => a.ttl));
		await setCachedResponse(cacheKey, answers, minTtl);
	}

	response.answers = answers as Dns2Answer[];
	return response;
}

interface RecordEntry {
	type: string;
	content: string;
	ttl: number;
	priority: number | null;
}

function convertRecordToAnswer(
	name: string,
	record: RecordEntry,
	_requestedType: number,
): DnsAnswer | null {
	const baseAnswer = {
		name,
		class: DNS_CLASS.IN,
		ttl: record.ttl,
	};

	switch (record.type) {
		case "a":
			return {
				...baseAnswer,
				type: DNS_TYPE.A,
				data: { address: record.content },
			};

		case "aaaa":
			return {
				...baseAnswer,
				type: DNS_TYPE.AAAA,
				data: { address: record.content },
			};

		case "cname":
			return {
				...baseAnswer,
				type: DNS_TYPE.CNAME,
				data: { domain: record.content },
			};

		case "txt":
			return {
				...baseAnswer,
				type: DNS_TYPE.TXT,
				data: { data: record.content },
			};

		case "mx":
			return {
				...baseAnswer,
				type: DNS_TYPE.MX,
				data: {
					preference: record.priority ?? 10,
					exchange: record.content,
				},
			};

		case "ns":
			return {
				...baseAnswer,
				type: DNS_TYPE.NS,
				data: { domain: record.content },
			};

		case "srv": {
			// SRV content format: "priority weight port target"
			const srvParts = record.content.split(" ");
			if (srvParts.length >= 4) {
				return {
					...baseAnswer,
					type: DNS_TYPE.SRV,
					data: {
						priority: parseInt(srvParts[0], 10),
						weight: parseInt(srvParts[1], 10),
						port: parseInt(srvParts[2], 10),
						target: srvParts[3],
					},
				};
			}
			return null;
		}

		case "caa": {
			// CAA content format: "flags tag value"
			const caaParts = record.content.split(" ");
			if (caaParts.length >= 3) {
				return {
					...baseAnswer,
					type: DNS_TYPE.CAA,
					data: {
						flags: parseInt(caaParts[0], 10),
						tag: caaParts[1],
						value: caaParts.slice(2).join(" "),
					},
				};
			}
			return null;
		}

		default:
			logger.warn("Unknown DNS record type", { type: record.type });
			return null;
	}
}

// Handle queries for Ploy nameserver hostnames (A/AAAA records for *.ns.ploy.io)
function handleNameserverQuery(
	response: DnsPacket,
	name: string,
	type: number,
): DnsPacket {
	const answers: DnsAnswer[] = [];

	if (type === DNS_TYPE.A) {
		answers.push({
			name,
			type: DNS_TYPE.A,
			class: DNS_CLASS.IN,
			ttl: 86400,
			data: { address: DNS_RESOLVER_IPV4 },
		});
	} else if (type === DNS_TYPE.AAAA && DNS_RESOLVER_IPV6 !== "::1") {
		// Only return AAAA if we have a real IPv6 address configured
		answers.push({
			name,
			type: DNS_TYPE.AAAA,
			class: DNS_CLASS.IN,
			ttl: 86400,
			data: { address: DNS_RESOLVER_IPV6 },
		});
	}

	response.answers = answers as Dns2Answer[];
	logger.debug("Resolved Ploy nameserver query", {
		name,
		type,
		answers: answers.length,
	});
	return response;
}
