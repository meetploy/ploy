import { logger } from "@meetploy/logger";
import { ExpiringMemoryCache } from "@meetploy/shared";

const dnsResponseCache = new ExpiringMemoryCache<CachedDnsResponse>();

export interface CachedDnsResponse {
	answers: DnsAnswer[];
	cachedAt: number;
}

export interface DnsAnswer {
	name: string;
	type: number;
	class: number;
	ttl: number;
	data: unknown;
}

export async function getCachedResponse(
	cacheKey: string,
): Promise<DnsAnswer[] | null> {
	try {
		const cached = dnsResponseCache.get(cacheKey);
		if (!cached) {
			return null;
		}

		const elapsed = Math.floor((Date.now() - cached.cachedAt) / 1000);

		// Adjust TTLs based on elapsed time
		const answers = cached.answers.map((answer) => ({
			...answer,
			ttl: Math.max(0, answer.ttl - elapsed),
		}));

		// If all TTLs expired, return null
		if (answers.every((a) => a.ttl <= 0)) {
			return null;
		}

		return answers;
	} catch (error) {
		logger.warn("Failed to get cached DNS response", { cacheKey, error });
		return null;
	}
}

export async function setCachedResponse(
	cacheKey: string,
	answers: DnsAnswer[],
	ttl: number,
): Promise<void> {
	try {
		const data: CachedDnsResponse = {
			answers,
			cachedAt: Date.now(),
		};

		// Cache for the minimum TTL
		const cacheTtl = Math.max(1, Math.min(ttl, 300)); // Cap at 5 minutes
		dnsResponseCache.set(cacheKey, data, cacheTtl * 1000);
	} catch (error) {
		logger.warn("Failed to cache DNS response", { cacheKey, error });
	}
}
