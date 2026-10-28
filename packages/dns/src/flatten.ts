import dns from "dns/promises";

import { logger } from "@meetploy/logger";

import { DnsProviderError } from "./types.js";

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

/** Lookup errors that mean "no such records", as opposed to a failed lookup. */
const NO_RECORDS_CODES = new Set<string>([dns.NODATA, dns.NOTFOUND]);

function isNoRecords(error: unknown): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		typeof error.code === "string" &&
		NO_RECORDS_CODES.has(error.code)
	);
}

/**
 * Follow a CNAME chain to its final target name. In strict mode a failed
 * lookup throws instead of being read as the end of the chain.
 */
async function resolveChain(target: string, strict: boolean): Promise<string> {
	let current = target;

	for (let depth = 0; depth < MAX_CNAME_DEPTH; depth++) {
		try {
			const cnameRecords = await dns.resolveCname(current);
			if (cnameRecords.length > 0) {
				current = cnameRecords[0];
				continue;
			}
		} catch (error) {
			if (strict && !isNoRecords(error)) {
				throw error;
			}
		}

		return current;
	}

	logger.warn("CNAME chain too deep", { target, depth: MAX_CNAME_DEPTH });
	return current;
}

async function resolveAddresses(
	name: string,
	type: number,
	strict: boolean,
): Promise<string[]> {
	try {
		return type === FLATTEN_TYPE.A
			? await dns.resolve4(name)
			: await dns.resolve6(name);
	} catch (error) {
		if (strict && !isNoRecords(error)) {
			throw error;
		}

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
 *
 * Only a definite "no records" answer yields an empty list. Any other lookup
 * failure (SERVFAIL, timeout) throws, so a sync fails and the zone keeps the
 * addresses it already serves instead of deleting them.
 */
export async function resolveFlattened(
	target: string,
): Promise<{ a: string[]; aaaa: string[] }> {
	try {
		const current = await resolveChain(target, true);
		const [a, aaaa] = await Promise.all([
			resolveAddresses(current, FLATTEN_TYPE.A, true),
			resolveAddresses(current, FLATTEN_TYPE.AAAA, true),
		]);

		return { a, aaaa };
	} catch (error) {
		logger.warn("Could not resolve flattened CNAME target", {
			target,
			error: String(error),
		});

		throw new DnsProviderError(
			`Could not resolve ${target} for the apex CNAME record`,
		);
	}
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

	const current = await resolveChain(target, false);
	const addresses = await resolveAddresses(current, requestedType, false);

	return addresses.map((address) => ({
		name: originalName,
		type: requestedType,
		class: DNS_CLASS_IN,
		ttl: FLATTENED_TTL,
		address,
	}));
}
