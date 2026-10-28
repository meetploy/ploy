import dns from "dns/promises";

import { logger } from "@meetploy/logger";

const MAX_CNAME_DEPTH = 10;

/** DNS record type numbers, as they appear on the wire. */
export const FLATTEN_TYPE = {
	A: 1,
	AAAA: 28,
} as const;

const DNS_CLASS_IN = 1;

/**
 * Flattened answers are synthesised from someone else's records, so they keep
 * a short TTL regardless of what the CNAME record itself asked for.
 */
export const FLATTENED_TTL = 300;

export interface FlattenedAnswer {
	name: string;
	type: number;
	class: number;
	ttl: number;
	address: string;
}

/** Follow a CNAME chain to its final target name. */
async function resolveChain(target: string): Promise<string> {
	let current = target;

	for (let depth = 0; depth < MAX_CNAME_DEPTH; depth++) {
		try {
			const cnameRecords = await dns.resolveCname(current);
			if (cnameRecords.length > 0) {
				current = cnameRecords[0];
				continue;
			}
		} catch {
			// Not a CNAME, so this is the final target.
		}

		return current;
	}

	logger.warn("CNAME chain too deep", { target, depth: MAX_CNAME_DEPTH });
	return current;
}

async function resolveAddresses(name: string, type: number): Promise<string[]> {
	try {
		return type === FLATTEN_TYPE.A
			? await dns.resolve4(name)
			: await dns.resolve6(name);
	} catch (error) {
		logger.debug("Failed to resolve addresses for CNAME flattening", {
			target: name,
			type,
			error,
		});
		return [];
	}
}

/**
 * Resolve a CNAME target to plain address lists. Used to materialise apex
 * CNAME flattening into real A/AAAA record sets for providers that have no
 * flattening of their own.
 */
export async function resolveFlattened(
	target: string,
): Promise<{ a: string[]; aaaa: string[] }> {
	const current = await resolveChain(target);
	const [a, aaaa] = await Promise.all([
		resolveAddresses(current, FLATTEN_TYPE.A),
		resolveAddresses(current, FLATTEN_TYPE.AAAA),
	]);

	return { a, aaaa };
}

/**
 * Flatten a CNAME into answers for the requested address type, shaped for a
 * DNS response.
 */
export async function flattenCname(
	originalName: string,
	target: string,
	requestedType: number,
): Promise<FlattenedAnswer[]> {
	if (requestedType !== FLATTEN_TYPE.A && requestedType !== FLATTEN_TYPE.AAAA) {
		return [];
	}

	const current = await resolveChain(target);
	const addresses = await resolveAddresses(current, requestedType);

	return addresses.map((address) => ({
		name: originalName,
		type: requestedType,
		class: DNS_CLASS_IN,
		ttl: FLATTENED_TTL,
		address,
	}));
}
