import dns from "dns/promises";

import { DNS_CLASS, DNS_TYPE } from "@/dns/types.js";

import { logger } from "@meetploy/logger";

const MAX_CNAME_DEPTH = 10;

export interface FlattenedAnswer {
	name: string;
	type: number;
	class: number;
	ttl: number;
	address: string;
}

export async function flattenCname(
	originalName: string,
	target: string,
	requestedType: number,
): Promise<FlattenedAnswer[]> {
	const answers: FlattenedAnswer[] = [];
	let current = target;
	let depth = 0;

	while (depth < MAX_CNAME_DEPTH) {
		// Check if target is another CNAME
		try {
			const cnameRecords = await dns.resolveCname(current);
			if (cnameRecords.length > 0) {
				current = cnameRecords[0];
				depth++;
				continue;
			}
		} catch {
			// Not a CNAME, continue to resolve A/AAAA
		}

		// Resolve to A records
		if (requestedType === DNS_TYPE.A) {
			try {
				const aRecords = await dns.resolve4(current);
				for (const ip of aRecords) {
					answers.push({
						name: originalName,
						type: DNS_TYPE.A,
						class: DNS_CLASS.IN,
						ttl: 300,
						address: ip,
					});
				}
			} catch (error) {
				logger.debug("Failed to resolve A records for CNAME flattening", {
					target: current,
					error,
				});
			}
		}

		// Resolve to AAAA records
		if (requestedType === DNS_TYPE.AAAA) {
			try {
				const aaaaRecords = await dns.resolve6(current);
				for (const ip of aaaaRecords) {
					answers.push({
						name: originalName,
						type: DNS_TYPE.AAAA,
						class: DNS_CLASS.IN,
						ttl: 300,
						address: ip,
					});
				}
			} catch (error) {
				logger.debug("Failed to resolve AAAA records for CNAME flattening", {
					target: current,
					error,
				});
			}
		}

		break;
	}

	if (depth >= MAX_CNAME_DEPTH) {
		logger.warn("CNAME chain too deep", { target, depth });
	}

	return answers;
}
